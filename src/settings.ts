import * as net from 'node:net';

/** The configuration operations needed for address migration. */
export interface AddressConfiguration {
    get<T>(section: string, defaultValue: T): T;
    inspect<T>(section: string): {
        globalValue?: T;
        workspaceValue?: T;
        workspaceFolderValue?: T;
    } | undefined;
}

/** The selected address and whether an old explicit TCP setting supplied it. */
export interface AddressSelection {
    selection: string;
    migrated: boolean;
}

function hasOverride(config: AddressConfiguration, key: string): boolean {
    const inspected = config.inspect(key);

    return inspected?.globalValue !== undefined
        || inspected?.workspaceValue !== undefined
        || inspected?.workspaceFolderValue !== undefined;
}

/** Preserve explicitly configured legacy TCP without using manifest defaults. */
export function readAddressSelection(config: AddressConfiguration): AddressSelection {
    const selected = config.get('address', 'auto');

    if (hasOverride(config, 'address')) {
        return { selection: selected, migrated: false };
    }

    if (!hasOverride(config, 'host') && !hasOverride(config, 'port')) {
        return { selection: selected, migrated: false };
    }

    const rawHost = config.get('host', '127.0.0.1');
    const host = net.isIP(rawHost) === 6 ? '[' + rawHost + ']' : rawHost;
    const port = config.get('port', 9090);

    return {
        selection: 'tcp:' + host + ':' + port,
        migrated: true,
    };
}
