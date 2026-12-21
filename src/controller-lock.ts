import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { createServer } from 'node:net'

export async function acquireControllerLock(directory: string) {
  const canonical = await realpath(directory)
  const digest = createHash('sha256').update(canonical).digest()
  // Outside macOS's ephemeral range. A collision is treated as occupied.
  const port = 42000 + (digest.readUInt16BE(0) % 4096)
  const reservation = createServer((socket) => socket.destroy())

  await new Promise<void>((done, fail) => {
    reservation.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        fail(
          new Error(
            'Controller reservation is occupied on 127.0.0.1:' +
              port +
              '. Stop the controller for this checkout or inspect that local port.'
          )
        )
      } else {
        fail(err)
      }
    })

    reservation.listen(port, '127.0.0.1', done)
  })

  return reservation
}
