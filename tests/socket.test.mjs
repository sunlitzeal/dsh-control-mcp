import test from 'node:test'
import assert from 'node:assert/strict'
import * as sharedSocket from '../shared/socket.mjs'
import * as hostSocket from '../host/lib/socket.js'

test('socketEndpoint maps Windows paths deterministically and case-insensitively', () => {
  const pipeA = sharedSocket.socketEndpoint('C:\\Users\\Alice\\.dsh-control\\host.sock', 'win32')
  const pipeB = sharedSocket.socketEndpoint('c:\\users\\alice\\.dsh-control\\HOST.SOCK', 'win32')
  assert.match(pipeA, /^\\\\\.\\pipe\\dsh-control-[0-9a-f]{16}$/)
  assert.equal(pipeA, pipeB)
})

test('socketEndpoint preserves explicit Windows pipes and POSIX paths', () => {
  const explicit = '\\\\.\\pipe\\custom-pipe-123'
  assert.equal(sharedSocket.socketEndpoint(explicit, 'win32'), explicit)
  assert.equal(sharedSocket.socketEndpoint('/tmp/dsh-control.sock', 'linux'), '/tmp/dsh-control.sock')
  assert.equal(sharedSocket.socketEndpoint('/tmp/dsh-control.sock', 'darwin'), '/tmp/dsh-control.sock')
})

test('environment overrides controlHome and socketPath consistently across shared and host modules', () => {
  const env = {
    DSH_CONTROL_HOME: 'D:\\custom-home',
    DSH_CONTROL_SOCKET: 'D:\\custom-home\\custom.sock',
  }
  assert.equal(sharedSocket.controlHome(env, 'C:\\Users\\Bob'), 'D:\\custom-home')
  assert.equal(sharedSocket.socketPath(env, 'C:\\Users\\Bob'), 'D:\\custom-home\\custom.sock')
  assert.equal(sharedSocket.hostEndpoint(env, 'win32'), hostSocket.hostEndpoint(env, 'win32'))
  assert.equal(sharedSocket.runsDir(env, 'C:\\Users\\Bob'), hostSocket.runsDir(env, 'C:\\Users\\Bob'))
})
