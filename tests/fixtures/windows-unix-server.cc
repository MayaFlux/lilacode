/** Test-only WinSock AF_UNIX server for the Windows adapter integration test. */

#ifndef NOMINMAX
#define NOMINMAX
#endif

#include <winsock2.h>
#include <afunix.h>

#include <cstdio>
#include <cstring>
#include <string>

namespace {

bool send_all(SOCKET connection, const char* message)
{
    const size_t length = std::strlen(message);
    size_t sent = 0;

    while (sent < length) {
        const int count = send(connection, message + sent, static_cast<int>(length - sent), 0);
        if (count == SOCKET_ERROR || count == 0) {
            return false;
        }

        sent += static_cast<size_t>(count);
    }

    return true;
}

bool serve(SOCKET connection)
{
    std::string pending;
    char buffer[4096];

    while (true) {
        const int count = recv(connection, buffer, sizeof(buffer), 0);
        if (count <= 0) {
            return count == 0;
        }

        pending.append(buffer, count);

        size_t newline;
        while ((newline = pending.find('\n')) != std::string::npos) {
            const std::string line = pending.substr(0, newline);
            pending.erase(0, newline + 1);

            if (line.rfind("@session ", 0) == 0) {
                if (!send_all(connection, "{\"status\":\"success\",\"message\":\"ready\"}\n")) {
                    return false;
                }
            } else if (line == "@ping") {
                if (!send_all(connection, "{\"status\":\"success\",\"message\":\"pong\"}\n")) {
                    return false;
                }
            } else if (line == "good") {
                if (!send_all(connection, "\n")) {
                    return false;
                }
            } else if (line == "bad") {
                if (!send_all(connection, "{\"status\":\"error\",\"message\":\"failed\"}\n")) {
                    return false;
                }
            } else if (line == "quit") {
                shutdown(connection, SD_BOTH);
                return true;
            }
        }
    }
}

}

int main(int argc, char** argv)
{
    if (argc != 2) {
        std::fputs("Expected one AF_UNIX socket path\n", stderr);
        return 1;
    }

    sockaddr_un address {};
    const size_t path_length = std::strlen(argv[1]);
    if (path_length == 0 || path_length >= sizeof(address.sun_path)) {
        std::fputs("AF_UNIX socket path is empty or too long\n", stderr);
        return 1;
    }

    WSADATA winsock {};
    if (WSAStartup(MAKEWORD(2, 2), &winsock) != 0) {
        std::fputs("WSAStartup failed\n", stderr);
        return 1;
    }

    SOCKET listener = ::socket(AF_UNIX, SOCK_STREAM, 0);
    SOCKET connection = INVALID_SOCKET;
    int result = 1;

    if (listener == INVALID_SOCKET) {
        std::fprintf(stderr, "AF_UNIX socket failed: %d\n", WSAGetLastError());
    } else {
        address.sun_family = AF_UNIX;
        std::memcpy(address.sun_path, argv[1], path_length + 1);

        if (bind(listener, reinterpret_cast<const sockaddr*>(&address), sizeof(address)) == SOCKET_ERROR) {
            std::fprintf(stderr, "AF_UNIX bind failed: %d\n", WSAGetLastError());
        } else if (listen(listener, 1) == SOCKET_ERROR) {
            std::fprintf(stderr, "AF_UNIX listen failed: %d\n", WSAGetLastError());
        } else {
            std::puts("READY");
            std::fflush(stdout);

            connection = accept(listener, nullptr, nullptr);
            if (connection == INVALID_SOCKET) {
                std::fprintf(stderr, "AF_UNIX accept failed: %d\n", WSAGetLastError());
            } else {
                result = serve(connection) ? 0 : 1;
            }
        }
    }

    if (connection != INVALID_SOCKET) {
        closesocket(connection);
    }
    if (listener != INVALID_SOCKET) {
        closesocket(listener);
    }

    DeleteFileA(argv[1]);
    WSACleanup();
    return result;
}
