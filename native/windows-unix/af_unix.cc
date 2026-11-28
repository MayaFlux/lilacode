#define NOMINMAX
#include <winsock2.h>
#include <afunix.h>
#include <node_api.h>

#include <atomic>
#include <cstddef>
#include <cstring>
#include <memory>
#include <mutex>
#include <string>
#include <utility>
#include <vector>

namespace {

constexpr size_t read_size = 16 * 1024;

struct Session {
    napi_env env;
    napi_ref callbacks[4] {};
    std::atomic<SOCKET> socket { INVALID_SOCKET };
    std::atomic<bool> closed { false };
    bool paused = false;
    bool reading = false;

    explicit Session(napi_env value) : env(value) {}

    ~Session()
    {
        for (auto& callback : callbacks) {
            if (callback) {
                napi_delete_reference(env, callback);
            }
        }
    }

    void close()
    {
        closed = true;
        const SOCKET current = socket.exchange(INVALID_SOCKET);
        if (current != INVALID_SOCKET) {
            shutdown(current, SD_BOTH);
            closesocket(current);
        }
    }
};

struct Work {
    std::shared_ptr<Session> session;
    napi_async_work task = nullptr;
    int error = 0;

    explicit Work(std::shared_ptr<Session> owner) : session(std::move(owner)) {}
    virtual ~Work() = default;
};

struct ConnectWork : Work {
    std::string path;

    ConnectWork(std::shared_ptr<Session> owner, std::string value)
        : Work(std::move(owner)), path(std::move(value)) {}
};

struct ReadWork : Work {
    std::vector<char> bytes = std::vector<char>(read_size);
    int count = 0;

    explicit ReadWork(std::shared_ptr<Session> owner) : Work(std::move(owner)) {}
};

struct WriteWork : Work {
    std::vector<char> bytes;
    napi_ref callback = nullptr;

    WriteWork(std::shared_ptr<Session> owner, std::vector<char> value)
        : Work(std::move(owner)), bytes(std::move(value)) {}
};

std::once_flag winsock_once;
int winsock_error = 0;

std::string describe_error(int code)
{
    return "Windows AF_UNIX socket error " + std::to_string(code);
}

void call(napi_env env, napi_ref reference, size_t argc = 0, napi_value* argv = nullptr)
{
    napi_value function;
    napi_value receiver;
    napi_get_reference_value(env, reference, &function);
    napi_get_undefined(env, &receiver);
    napi_call_function(env, receiver, function, argc, argv, nullptr);
}

void emit_error(const std::shared_ptr<Session>& session, int error)
{
    napi_value message;
    const std::string text = describe_error(error);
    napi_create_string_utf8(session->env, text.c_str(), text.size(), &message);
    call(session->env, session->callbacks[2], 1, &message);
}

std::shared_ptr<Session> owner_from_value(napi_env env, napi_value value)
{
    std::shared_ptr<Session>* owner = nullptr;
    if (napi_get_value_external(env, value, reinterpret_cast<void**>(&owner)) != napi_ok || !owner) {
        napi_throw_type_error(env, nullptr, "Invalid Windows AF_UNIX socket handle");
        return {};
    }

    return *owner;
}

bool queue_work(
    napi_env env,
    Work* work,
    const char* name,
    napi_async_execute_callback execute,
    napi_async_complete_callback complete)
{
    napi_value label;
    napi_create_string_utf8(env, name, NAPI_AUTO_LENGTH, &label);

    if (napi_create_async_work(env, nullptr, label, execute, complete, work, &work->task) != napi_ok) {
        return false;
    }

    if (napi_queue_async_work(env, work->task) != napi_ok) {
        napi_delete_async_work(env, work->task);
        return false;
    }

    return true;
}

void execute_connect(napi_env, void* data)
{
    auto* work = static_cast<ConnectWork*>(data);
    auto& session = work->session;

    if (session->closed) {
        return;
    }

    const SOCKET connection = ::socket(AF_UNIX, SOCK_STREAM, 0);
    if (connection == INVALID_SOCKET) {
        work->error = WSAGetLastError();
        return;
    }

    session->socket = connection;
    if (session->closed) {
        session->close();
        return;
    }

    sockaddr_un address {};
    address.sun_family = AF_UNIX;
    std::memcpy(address.sun_path, work->path.c_str(), work->path.size() + 1);

    if (::connect(connection, reinterpret_cast<const sockaddr*>(&address), sizeof(address)) == SOCKET_ERROR) {
        work->error = WSAGetLastError();
    }
}

void begin_read(const std::shared_ptr<Session>& session);

void complete_connect(napi_env env, napi_status status, void* data)
{
    std::unique_ptr<ConnectWork> work(static_cast<ConnectWork*>(data));
    napi_delete_async_work(env, work->task);

    if (work->session->closed) {
        return;
    }

    if (status != napi_ok || work->error) {
        work->session->close();
        emit_error(work->session, work->error ? work->error : WSA_OPERATION_ABORTED);
        return;
    }

    call(env, work->session->callbacks[0]);
    begin_read(work->session);
}

void execute_read(napi_env, void* data)
{
    auto* work = static_cast<ReadWork*>(data);
    const SOCKET connection = work->session->socket;

    if (connection == INVALID_SOCKET || work->session->closed) {
        return;
    }

    work->count = recv(connection, work->bytes.data(), static_cast<int>(work->bytes.size()), 0);
    if (work->count == SOCKET_ERROR) {
        work->error = WSAGetLastError();
    }
}

void complete_read(napi_env env, napi_status status, void* data)
{
    std::unique_ptr<ReadWork> work(static_cast<ReadWork*>(data));
    napi_delete_async_work(env, work->task);
    work->session->reading = false;

    if (work->session->closed) {
        return;
    }

    if (status != napi_ok || work->error) {
        work->session->close();
        emit_error(work->session, work->error ? work->error : WSA_OPERATION_ABORTED);
        return;
    }

    if (work->count == 0) {
        work->session->close();
        call(env, work->session->callbacks[3]);
        return;
    }

    napi_value buffer;
    void* copied = nullptr;
    napi_create_buffer_copy(env, work->count, work->bytes.data(), &copied, &buffer);
    call(env, work->session->callbacks[1], 1, &buffer);
    begin_read(work->session);
}

void begin_read(const std::shared_ptr<Session>& session)
{
    if (session->closed || session->paused || session->reading) {
        return;
    }

    session->reading = true;
    auto* work = new ReadWork(session);

    if (!queue_work(session->env, work, "lilacode:af_unix_read", execute_read, complete_read)) {
        session->reading = false;
        delete work;
        session->close();
        emit_error(session, WSAENOBUFS);
    }
}

void execute_write(napi_env, void* data)
{
    auto* work = static_cast<WriteWork*>(data);
    size_t sent = 0;

    while (sent < work->bytes.size()) {
        const SOCKET connection = work->session->socket;

        if (connection == INVALID_SOCKET || work->session->closed) {
            work->error = WSA_OPERATION_ABORTED;
            return;
        }

        const size_t remaining = work->bytes.size() - sent;
        const int count = send(connection, work->bytes.data() + sent, static_cast<int>(remaining), 0);

        if (count == SOCKET_ERROR) {
            work->error = WSAGetLastError();
            return;
        }

        if (count == 0) {
            work->error = WSAECONNRESET;
            return;
        }

        sent += static_cast<size_t>(count);
    }
}

void complete_write(napi_env env, napi_status status, void* data)
{
    std::unique_ptr<WriteWork> work(static_cast<WriteWork*>(data));
    napi_delete_async_work(env, work->task);

    napi_value argument;
    if (status != napi_ok || work->error) {
        const std::string message = describe_error(work->error ? work->error : WSA_OPERATION_ABORTED);
        napi_create_string_utf8(env, message.c_str(), message.size(), &argument);
    } else {
        napi_get_undefined(env, &argument);
    }

    call(env, work->callback, 1, &argument);
    napi_delete_reference(env, work->callback);
}

void finalize_session(napi_env, void* data, void*)
{
    auto* owner = static_cast<std::shared_ptr<Session>*>(data);
    (*owner)->close();
    delete owner;
}

napi_value connect_socket(napi_env env, napi_callback_info info)
{
    size_t argc = 5;
    napi_value argv[5];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);

    if (argc != 5) {
        napi_throw_type_error(env, nullptr, "AF_UNIX connect requires a path and four callbacks");
        return nullptr;
    }

    size_t length = 0;
    napi_get_value_string_utf8(env, argv[0], nullptr, 0, &length);

    sockaddr_un address {};
    if (length == 0 || length >= sizeof(address.sun_path)) {
        napi_throw_range_error(env, nullptr, "Windows AF_UNIX path is empty or too long");
        return nullptr;
    }

    std::string path(length + 1, '\0');
    napi_get_value_string_utf8(env, argv[0], path.data(), path.size(), &length);
    path.resize(length);

    if (path.find('\0') != std::string::npos) {
        napi_throw_type_error(env, nullptr, "Windows AF_UNIX path contains a NUL byte");
        return nullptr;
    }

    std::call_once(winsock_once, [] {
        WSADATA data {};
        winsock_error = WSAStartup(MAKEWORD(2, 2), &data);
    });

    if (winsock_error) {
        napi_throw_error(env, nullptr, describe_error(winsock_error).c_str());
        return nullptr;
    }

    auto session = std::make_shared<Session>(env);
    for (int index = 0; index < 4; ++index) {
        napi_valuetype type;
        napi_typeof(env, argv[index + 1], &type);

        if (type != napi_function) {
            napi_throw_type_error(env, nullptr, "AF_UNIX event handlers must be functions");
            return nullptr;
        }

        napi_create_reference(env, argv[index + 1], 1, &session->callbacks[index]);
    }

    auto* work = new ConnectWork(session, std::move(path));
    if (!queue_work(env, work, "lilacode:af_unix_connect", execute_connect, complete_connect)) {
        delete work;
        napi_throw_error(env, nullptr, "Could not queue Windows AF_UNIX connection");
        return nullptr;
    }

    napi_value handle;
    auto* owner = new std::shared_ptr<Session>(std::move(session));
    napi_create_external(env, owner, finalize_session, nullptr, &handle);
    return handle;
}

napi_value write_socket(napi_env env, napi_callback_info info)
{
    size_t argc = 3;
    napi_value argv[3];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);

    if (argc != 3) {
        napi_throw_type_error(env, nullptr, "AF_UNIX write requires a handle, buffer, and callback");
        return nullptr;
    }

    auto session = owner_from_value(env, argv[0]);
    if (!session) {
        return nullptr;
    }

    bool is_buffer = false;
    napi_is_buffer(env, argv[1], &is_buffer);
    if (!is_buffer) {
        napi_throw_type_error(env, nullptr, "AF_UNIX write expects a Buffer");
        return nullptr;
    }

    void* bytes = nullptr;
    size_t length = 0;
    napi_get_buffer_info(env, argv[1], &bytes, &length);
    const char* begin = static_cast<const char*>(bytes);
    std::vector<char> copy;
    if (length > 0) {
        copy.assign(begin, begin + length);
    }

    auto* work = new WriteWork(session, std::move(copy));
    napi_create_reference(env, argv[2], 1, &work->callback);

    if (!queue_work(env, work, "lilacode:af_unix_write", execute_write, complete_write)) {
        napi_delete_reference(env, work->callback);
        delete work;
        napi_throw_error(env, nullptr, "Could not queue Windows AF_UNIX write");
        return nullptr;
    }

    napi_value result;
    napi_get_undefined(env, &result);
    return result;
}

napi_value pause_socket(napi_env env, napi_callback_info info)
{
    size_t argc = 1;
    napi_value argv[1];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    auto session = owner_from_value(env, argv[0]);
    if (session) {
        session->paused = true;
    }
    return nullptr;
}

napi_value resume_socket(napi_env env, napi_callback_info info)
{
    size_t argc = 1;
    napi_value argv[1];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    auto session = owner_from_value(env, argv[0]);
    if (session) {
        session->paused = false;
        begin_read(session);
    }
    return nullptr;
}

napi_value close_socket(napi_env env, napi_callback_info info)
{
    size_t argc = 1;
    napi_value argv[1];
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    auto session = owner_from_value(env, argv[0]);
    if (session) {
        session->close();
    }
    return nullptr;
}

napi_value initialize(napi_env env, napi_value exports)
{
    napi_property_descriptor methods[] = {
        { "connect", nullptr, connect_socket, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "write", nullptr, write_socket, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "pause", nullptr, pause_socket, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "resume", nullptr, resume_socket, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "close", nullptr, close_socket, nullptr, nullptr, nullptr, napi_default, nullptr },
    };

    napi_define_properties(env, exports, sizeof(methods) / sizeof(methods[0]), methods);
    return exports;
}

} // namespace

NAPI_MODULE(NODE_GYP_MODULE_NAME, initialize)
