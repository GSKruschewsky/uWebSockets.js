/*
 * Authored by Alex Hultman, 2018-2026.
 * Intellectual property of third-party.

 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at

 *     http://www.apache.org/licenses/LICENSE-2.0

 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

#ifndef ADDON_UTILITIES_H
#define ADDON_UTILITIES_H

#include <openssl/ssl.h>
#include <openssl/x509.h>
#include <v8.h>
using namespace v8;

/* Getting internal pointer is different in recent V8 versions */
#if (V8_MAJOR_VERSION == 14)
    void *getInternalPointer(const Local<Object> &holder) {
        return holder->GetAlignedPointerFromInternalField(0, 0);
    }

    void setInternalPointer(const Local<Object> &holder, void *value) {
        holder->SetAlignedPointerInInternalField(0, value, 0);
    }
#else
    void *getInternalPointer(const Local<Object> &holder) {
        return holder->GetAlignedPointerFromInternalField(0);
    }

    void setInternalPointer(const Local<Object> &holder, void *value) {
        holder->SetAlignedPointerInInternalField(0, value);
    }
#endif

/* Unfortunately we _have_ to depend on Node.js crap */
#include <node.h>

/* Set between the loop's pre and post handlers (addon.cpp). Inside a loop turn every callback is a
 * plain call; the post handler runs one callback scope (ticks + microtasks) for the whole turn, so
 * a turn that dispatched a thousand messages pays for one scope instead of a thousand. Outside a
 * turn (uSockets timers, closing handles) MakeCallback keeps its per-call scope. */
thread_local int insideLoopTurn = 0;
thread_local int calledIntoJSThisTurn = 0;

/* A worker can be stopped (process.exit, terminate, an uncaught exception) while its loop still dispatches. On the main
 * thread all of those end the process on the spot.
 * MAYBE_STOPPING: 'exit' was emitted (addon.cpp), ask Node before the next call.
 * STOPPING: Node is stopping this thread's environment, or its cleanup hook (addon.cpp) is closing what is still open.
 * No JavaScript may run then. */
enum { RUNNING, MAYBE_STOPPING, STOPPING };
thread_local int environmentState = RUNNING;
thread_local int insideWorker = 0;

/* MakeCallback runs nothing once Node is stopping the environment, but a plain call does: process.exit() only cuts the
 * current one short. There is no public way to ask, other than to see whether MakeCallback runs a function. That costs
 * as much as the scope of a whole loop turn, so CallJS only asks when there is a reason to. */
bool AskIfStopping(Isolate *isolate) {
    static thread_local int ran;
    HandleScope hs(isolate);
    /* With JavaScript on the stack its exception may still be on the way through us, and V8 itself ends the calls */
    if (StackTrace::CurrentStackTrace(isolate, 1)->GetFrameCount()) {
        return false;
    }
    Local<Context> context = isolate->GetCurrentContext();
    /* MakeCallback also runs the pending ticks and microtasks, after the probe. If one of them emits 'exit' the state is
     * MAYBE_STOPPING again: ask once more. Should that repeat, the state stays and the next call asks. */
    int attempts = 0;
    do {
        ran = 0;
        environmentState = RUNNING;
        Local<Function> probe;
        if (Function::New(context, [](const FunctionCallbackInfo<Value> &) { ran = 1; }).ToLocal(&probe)) {
            (void) node::MakeCallback(isolate, context->Global(), probe, 0, nullptr, {0, 0});
        }
        if (!ran) {
            environmentState = STOPPING;
            return true;
        }
    } while (environmentState == MAYBE_STOPPING && ++attempts < 2);
    return false;
}

/* Returns empty if f threw, was cut short, or did not run because the environment is stopping */
MaybeLocal<Value> CallJS(Isolate *isolate, Local<Function> f, int argc, Local<Value> *argv) {
    extern int calledIntoJS;
    extern thread_local int insideCorkCallback;
    if (environmentState != RUNNING && (environmentState == STOPPING || AskIfStopping(isolate))) {
        return {};
    }
    /* All calls we do into JS are properly corked, except for res.cork, where we increase the counter explicitly */
    insideCorkCallback++;
    MaybeLocal<Value> ret;
    if (insideLoopTurn) {
        calledIntoJSThisTurn = 1;
        Local<Context> context = isolate->GetCurrentContext();
        ret = f->Call(context, context->Global(), argc, argv);
    } else {
        /* Slow path */
        ret = node::MakeCallback(isolate, isolate->GetCurrentContext()->Global(), f, argc, argv, {0, 0});
    }
    insideCorkCallback--;
    if (ret.IsEmpty() && insideWorker && insideLoopTurn) {
        AskIfStopping(isolate);
    }
    return ret;
}

/* Call after a request handler. uWS aborts the process if one returns with neither a response nor an abort handler. A
 * handler that did not get to do either because its thread is stopping is not at fault: close the socket instead. */
template <typename RES>
void CloseIfStopping(RES *res, const Local<Object> &resObject) {
    /* The pointer is cleared once responded, closed, aborted or upgraded: then res may be gone */
    if (environmentState == STOPPING && getInternalPointer(resObject)) {
        setInternalPointer(resObject, nullptr);
        res->close();
    }
}

Local<v8::ArrayBuffer> ArrayBuffer_New(Isolate *isolate, void *data, size_t length) {
    std::unique_ptr<BackingStore> backingStore = ArrayBuffer::NewBackingStore(data, length, [](void* data, size_t length, void* deleter_data) {}, nullptr);
    return ArrayBuffer::New(isolate, std::shared_ptr<BackingStore>(backingStore.release()));
}

Local<v8::ArrayBuffer> ArrayBuffer_NewCopy(Isolate *isolate, void *data, size_t length) {
    Local<ArrayBuffer> ab = ArrayBuffer::New(isolate, length);
    memcpy(ab->GetBackingStore()->Data(), data, length);
    return ab;
}

struct PerSocketData {
    UniquePersistent<Object> socketPf;
};

/* One persistent ArrayBuffer per loop receive buffer (plain, TLS plaintext), created on first use and
 * detached at environment cleanup. A message that lies inside one of them is handed to JS as a
 * Uint8Array over it (no backing store, no detach per message); anything else falls back to a fresh
 * ArrayBuffer that the caller detaches after the callback (fallback is set in that case). */
thread_local UniquePersistent<ArrayBuffer> recvBufferPf[2];

Local<Value> RecvBufferView(Isolate *isolate, struct us_loop_t *loop, std::string_view message, Local<ArrayBuffer> &fallback) {
    unsigned int offset;
    int which = us_loop_recv_buffer_of(loop, message.data(), (unsigned int) message.length(), &offset);
    if (which < 0) {
        fallback = ArrayBuffer_New(isolate, (void *) message.data(), message.length());
        return fallback;
    }
    if (recvBufferPf[which].IsEmpty()) {
        unsigned int length;
        char *buffer = us_loop_recv_buffer(loop, which, &length);
        recvBufferPf[which].Reset(isolate, ArrayBuffer_New(isolate, buffer, length));
    }
    return Uint8Array::New(Local<ArrayBuffer>::New(isolate, recvBufferPf[which]), offset, message.length());
}

void DetachRecvBufferViews(Isolate *isolate) {
    /* The environment cleanup hook runs without a handle scope of its own when Node ends by itself */
    HandleScope hs(isolate);
    for (int which = 0; which < 2; which++) {
        if (!recvBufferPf[which].IsEmpty()) {
            Local<ArrayBuffer>::New(isolate, recvBufferPf[which])->Detach();
            recvBufferPf[which].Reset();
        }
    }
}

struct PerContextData {
    Isolate *isolate;
    UniquePersistent<Object> reqTemplate[2]; // 0 = non-SSL/SSL, 1 = Http3
    UniquePersistent<Object> resTemplate[4]; // 0 = non-SSL, 1 = SSL, 2 = Http3
    UniquePersistent<Object> wsTemplate[4];  // 0 = non-SSL (server), 1 = SSL (server), 2 = non-SSL (client), 3 = SSL (client)

    /* We hold all apps until free */
    std::vector<std::unique_ptr<uWS::App>> apps;
    std::vector<std::unique_ptr<uWS::SSLApp>> sslApps;
    std::vector<std::unique_ptr<uWS::CliApp>> cliApps;
    std::vector<std::unique_ptr<uWS::CliSSLApp>> cliSSLApps;
};

template <class APP>
static constexpr int getAppTypeIndex() {
    /* Returns 1 for SSLApp and 0 for App */
    //return std::is_same<APP, uWS::SSLApp>::value;

    /* Returns 2 for H3App */

    if constexpr (std::is_same<APP, uWS::App>::value) {
        return 0;
    } else if constexpr (std::is_same<APP, uWS::SSLApp>::value) {
        return 1;
    } else if constexpr (std::is_same<APP, uWS::CliApp>::value) {
        return 2; 
    } else if constexpr (std::is_same<APP, uWS::CliSSLApp>::value) {
        return 3; 
    } else if constexpr (std::is_same<APP, uWS::H3App>::value) {
        return 2;
    } else {
        // why does this fail?
        //static_assert(false);
    }
}

static inline bool missingArguments(int length, const FunctionCallbackInfo<Value> &args) {
    if (args.Length() < length) {
        std::string message = "Function requires at least ";
        message += std::to_string(length);
        message += " arguments.";
        args.GetReturnValue().Set(args.GetIsolate()->ThrowException(v8::Exception::Error(String::NewFromUtf8(args.GetIsolate(), message.c_str(), NewStringType::kNormal).ToLocalChecked())));
        return true;
    }
    return false;
}

struct Callback {
    bool invalid = false;
    UniquePersistent<Function> f;
    Callback(Isolate *isolate, const Local<Value> &value) {

        if (!value->IsFunction()) {
            invalid = true;
            return;
        }

        f.Reset(isolate, Local<Function>::Cast(value));
    }

    bool isInvalid(const FunctionCallbackInfo<Value> &args) {
        if (invalid) {
            args.GetReturnValue().Set(args.GetIsolate()->ThrowException(v8::Exception::Error(String::NewFromUtf8(args.GetIsolate(), "Passed callback is not a valid function.", NewStringType::kNormal).ToLocalChecked())));
        }
        return invalid;
    }

    UniquePersistent<Function> &&getFunction() {
        return std::move(f);
    }
};

template <bool AllowStringView = false>
class NativeString {
    char *data;
    size_t length;
    bool allocated = false;
    bool invalid = false;

    // Static thread-local state shared by all NativeString instances on this thread
    inline static thread_local std::vector<char> pool = std::vector<char>(128 * 1024);
    inline static thread_local size_t pool_offset = 0;
    inline static thread_local int ref_count = 0;

    static char* alloc(size_t size) {
        // Ensure size is a multiple of 8
        size = (size + 7) & ~7;

        // Fallback for allocations larger than the remaining pool space
        if (pool_offset + size > pool.size()) {
            // Mark for external cleanup if using instance-based logic
            // (Note: In a pure static alloc, you'd need a way to track this)
            return (char*)std::malloc(size);
        }

        char* ptr = pool.data() + pool_offset;
        pool_offset += size;
        return ptr;
    }

    // Provided for completeness, though the "pool" doesn't actually free individual slices
    static void free(char* ptr) {
        if (ptr < pool.data() || ptr >= pool.data() + pool.size()) {
            ::free(ptr);
        }
    }

public:
    NativeString(Isolate *isolate, const Local<Value> &value) {
        if (ref_count == 0) {
            pool_offset = 0; // Reset the "stack" when entering the first scope
        }
        ref_count++;

        if (value->IsUndefined()) {
            data = nullptr;
            length = 0;
        } else if (value->IsString()) {
            Local<String> string = Local<String>::Cast(value);

            /* StringView path is Latin-1, not Utf-8 */

            #if (V8_MAJOR_VERSION == 14)
                // Fallback
                length = string->Utf8LengthV2(isolate);
                data = alloc(length);
                allocated = true;
                string->WriteUtf8V2(isolate, data, length);
            #else
                // Fallback
                length = string->Utf8Length(isolate);
                data = alloc(length);
                allocated = true;
                string->WriteUtf8(isolate, data, length, nullptr, String::WriteOptions::NO_NULL_TERMINATION);
            #endif


        } else if (value->IsArrayBufferView()) { /* DataView or TypedArray */
            Local<ArrayBufferView> arrayBufferView = Local<ArrayBufferView>::Cast(value);
            auto contents = arrayBufferView->Buffer()->GetBackingStore();
            length = arrayBufferView->ByteLength();
            data = (char *) contents->Data() + arrayBufferView->ByteOffset();
        } else if (value->IsArrayBuffer()) {
            Local<ArrayBuffer> arrayBuffer = Local<ArrayBuffer>::Cast(value);
            auto contents = arrayBuffer->GetBackingStore();
            length = contents->ByteLength();
            data = (char *) contents->Data();
        } else if (value->IsSharedArrayBuffer()) {
            Local<SharedArrayBuffer> arrayBuffer = Local<SharedArrayBuffer>::Cast(value);
            auto contents = arrayBuffer->GetBackingStore();
            length = contents->ByteLength();
            data = (char *) contents->Data();
        } else {
            invalid = true;
        }
    }

    bool isInvalid(const FunctionCallbackInfo<Value> &args) {
        if (invalid) {
            args.GetReturnValue().Set(args.GetIsolate()->ThrowException(v8::Exception::Error(String::NewFromUtf8(args.GetIsolate(), "Text and data can only be passed by String, ArrayBuffer or ArrayBufferView.", NewStringType::kNormal).ToLocalChecked())));
        }
        return invalid;
    }

    std::string_view getString() {
        return {data, length};
    }

    ~NativeString() {
        ref_count--;
        if (allocated) {
            free(data);
        }
    }
};

// Utility function to extract raw certificate data
std::string extractX509PemCertificate(SSL* ssl) {
    std::string pemCertificate;

    if (!ssl) {
        return pemCertificate;
    }

    // Get the peer certificate
    X509* peerCertificate = SSL_get_peer_certificate(ssl);
    if (!peerCertificate) {
        // No peer certificate available
        return pemCertificate;
    }

    // Convert X509 certificate to PEM format
    BIO* bio = BIO_new(BIO_s_mem());
    if(bio) {
        if (PEM_write_bio_X509(bio, peerCertificate)) {
            char* buffer;
            long length = BIO_get_mem_data(bio, &buffer);
            pemCertificate.assign(buffer, length);
        }
        BIO_free(bio);
    }

    // Free the peer certificate
    X509_free(peerCertificate);
    return pemCertificate;
}

#endif
