import * as net from 'node:net';
import { Duplex } from 'node:stream';
import { ResolvedAddress } from './address';
import { connectWindowsUnix } from './windows-unix';

/** Open one byte stream for the address the user selected. */
export function openConnection(address: ResolvedAddress): Duplex {
    if (address.kind === 'tcp') {
        return net.createConnection({
            host: address.host,
            port: address.port,
        });
    }

    if (address.kind === 'unix' && process.platform === 'win32') {
        return connectWindowsUnix(address.path);
    }

    return net.createConnection({ path: address.path });
}
