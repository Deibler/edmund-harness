// Stand-in for FaceTime with the control helper loaded: dials with the helper's
// own dial (native/facetime/control/dial.h), waits while the test's daemon
// hangs up, then writes a reply the way the helper does. Prints EPIPE and
// exits 0 if it survives; dies of SIGPIPE if the socket lets it.
#include "../../../native/facetime/control/dial.h"
#include <errno.h>
#include <stdio.h>

int main(int argc, char **argv) {
  if (argc < 2) return 2;
  int fd = edmundDialDaemon(argv[1]);
  if (fd < 0) {
    printf("no-dial\n");
    return 2;
  }
  usleep(300000);
  const char reply[] = "{\"id\":\"1\",\"ok\":true}\n";
  for (int i = 0; i < 10; i++) {
    if (write(fd, reply, sizeof(reply) - 1) < 0) {
      printf("%s\n", errno == EPIPE ? "EPIPE" : "error");
      return 0;
    }
    usleep(50000);
  }
  printf("wrote\n");
  return 0;
}
