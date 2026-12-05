// Dial the daemon's Unix socket. Shared by FaceTimeControl.m and the stand-in
// in tests/fixtures/sigpipe-standin.c, so the test runs this exact code.
//
// SO_NOSIGPIPE: a write to a daemon that has just hung up fails with EPIPE
// instead of raising SIGPIPE, whose default action ends the process. The
// process here is FaceTime itself. On 2026-12-05 a reply written as the
// daemon shut down ended FaceTime 28 ms later, and the next daemon had to
// launch it again. Messages died the same way until imcore-bridge 0.2.5.

#ifndef EDMUND_FACETIME_DIAL_H
#define EDMUND_FACETIME_DIAL_H

#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

static inline int edmundDialDaemon(const char *path) {
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) return -1;
  int one = 1;
  if (setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof(one)) != 0) {
    close(fd);
    return -1;
  }
  struct sockaddr_un addr;
  memset(&addr, 0, sizeof(addr));
  addr.sun_family = AF_UNIX;
  strlcpy(addr.sun_path, path, sizeof(addr.sun_path));
  if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
    close(fd);
    return -1;
  }
  return fd;
}

#endif
