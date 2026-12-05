// Stand-in for the call-audio helper and the mouth: dials with their own
// dial (native/facetime/audio/Wire.swift), waits while the test's daemon hangs
// up, then writes. Prints EPIPE and exits 0 if it survives.
import Foundation

let fd = dialDaemonSocket(CommandLine.arguments[1])
guard fd >= 0 else {
  print("no-dial")
  exit(2)
}
usleep(300_000)
for _ in 0..<10 {
  let n = "{\"event\":\"tick\"}\n".withCString { write(fd, $0, strlen($0)) }
  if n < 0 {
    print(errno == EPIPE ? "EPIPE" : "error")
    exit(0)
  }
  usleep(50_000)
}
print("wrote")
