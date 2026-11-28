import * as net from 'node:net';
import { Duplex } from 'node:stream';
import { ResolvedAddress } from './address';

/** Open one byte stream for the address the user selected. */
export function openConnection(address: ResolvedAddress): Duplex {
    if (address.kind === 'tcp') {
        return net.createConnection({
            host: address.host,
            port: address.port,
        });
    }

    if (address.kind === 'unix' && process.platform === 'win32') {
        throw new Error(
            'Windows AF_UNIX support is pending a native adapter; select a named pipe or an explicit TCP address',
        );
    }

    return net.createConnection({ path: address.path });
}
