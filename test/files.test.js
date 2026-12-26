const { test } = require('node:test');
const assert = require('node:assert/strict');
const SharexSDK = require('../src/SharexSDK');

const development = {
    server_url: 'http://localhost:6060#sharex-dev-token=' + 'a'.repeat(64),
    package_name: 'sharex.file.test'
};

class Socket {
    static current;

    constructor() {
        Socket.current = this;
        this.listeners = new Map();
        this.requests = [];
    }

    addEventListener(event, callback) { this.listeners.set(event, callback); }
    emit(event, value) { this.listeners.get(event)?.(value); }
    send(message) {
        const request = JSON.parse(message);
        this.requests.push(request);
        this.onSend?.(request);
    }

    close() { this.emit('close'); }

    reply(message) { this.emit('message', { data: JSON.stringify(message) }); }

    succeed(request, data = true) {
        this.reply({ action: 'plugin_file_result', requestId: request.requestId, ok: true, data });
    }

    fail(request, code) {
        this.reply({ action: 'plugin_file_result', requestId: request.requestId, ok: false, code });
    }
}

function connect(t) {
    const original = global.WebSocket;
    global.WebSocket = Socket;
    const sdk = new SharexSDK({ development });
    sdk.init();
    const socket = Socket.current;
    socket.emit('open');
    t.after(() => {
        sdk.disconnect();
        global.WebSocket = original;
    });
    return { sdk, socket };
}

test('File and Blob round-trip arbitrary bytes with acknowledged chunks', async t => {
    const { sdk, socket } = connect(t);
    const expected = Buffer.alloc(256 * 1024 + 17);
    for (let i = 0; i < expected.length; i++) expected[i] = (i * 37) % 256;
    let stored;
    let metadata;
    let transferId;
    let downloaded;
    socket.onSend = request => {
        switch (request.operation) {
            case 'upload_begin':
                transferId = request.requestId;
                stored = [];
                metadata = { id: 'saved', createdAt: 100, ...request.data };
                socket.succeed(request);
                break;
            case 'upload_chunk':
                assert.equal(request.data.transferId, transferId);
                stored.push(Buffer.from(request.data.chunk, 'base64'));
                socket.succeed(request);
                break;
            case 'upload_commit':
                assert.equal(request.data.transferId, transferId);
                queueMicrotask(() => socket.succeed(request, metadata));
                break;
            case 'read_begin':
                assert.deepEqual(request.data, { id: 'saved' });
                transferId = request.requestId;
                downloaded = 0;
                socket.succeed(request, metadata);
                break;
            case 'read_chunk':
                assert.equal(request.data.transferId, transferId);
                socket.succeed(request, {
                    chunk: stored[downloaded++].toString('base64'),
                    done: downloaded === stored.length
                });
                break;
        }
    };
    const file = new File([expected], 'Photo café.zip', { type: 'application/zip' });
    assert.deepEqual(await sdk.createFile(file), {
        id: 'saved', filename: file.name, size: expected.length, mimeType: file.type,
        createdAt: 100, expiresAt: null
    });
    assert.deepEqual(stored.map(chunk => chunk.length), [256 * 1024, 17]);
    assert.deepEqual(Buffer.concat(stored), expected);
    const download = await sdk.readFile('saved');
    assert.deepEqual(download.metadata, metadata);
    assert.equal(download.blob.type, file.type);
    assert.deepEqual(Buffer.from(await download.blob.arrayBuffer()), expected);

    const expiresAt = Date.now() + 30_000;
    assert.equal((await sdk.createFile(new Blob(), { filename: 'empty', expiresAt })).expiresAt, expiresAt);
    assert.deepEqual(stored, []);
    await assert.rejects(sdk.createFile(new Blob()), /Filename is required/);
});

test('listing pages interleave with deletes and carry persistent, temporary, and legacy metadata', async t => {
    const { sdk, socket } = connect(t);
    const persistent = { id: 'persistent', filename: 'document.pdf', size: 1024, mimeType: 'application/pdf', createdAt: 100, expiresAt: null };
    const temporary = { ...persistent, id: 'temporary', expiresAt: 200 };
    const legacy = { ...persistent, id: 'json:old.json', filename: 'old.json', mimeType: 'application/json' };

    const listing = sdk.listFiles();
    const deleting = sdk.deleteFile(temporary.id);
    const [firstList, deleteRequest] = socket.requests.slice(-2);
    assert.equal(firstList.operation, 'list');
    assert.equal(deleteRequest.operation, 'delete');
    assert.deepEqual(deleteRequest.data, { id: temporary.id });
    socket.succeed(deleteRequest);
    assert.equal(await deleting, undefined);

    socket.onSend = request => {
        if (request.operation === 'list') {
            assert.deepEqual(request.data, { cursor: 'next' });
            socket.succeed(request, { files: [legacy], cursor: null });
        } else if (request.operation === 'delete_json') {
            assert.deepEqual(request.data, { filename: 'old' });
            socket.succeed(request);
        } else if (request.operation === 'read_begin') {
            socket.fail(request, 'NOT_FOUND');
        }
    };
    socket.succeed(firstList, { files: [persistent, temporary], cursor: 'next' });
    assert.deepEqual(await listing, [persistent, temporary, legacy]);
    await assert.rejects(sdk.readFile(temporary.id), { code: 'NOT_FOUND' });
    assert.equal(await sdk.deleteJSONFile('old'), undefined);
});

test('legacy callbacks keep their shapes and handle old responses without request IDs', async t => {
    const { sdk, socket } = connect(t);
    const createFirst = new Promise(resolve => sdk.createJSONFile('first', { a: 1 }, resolve));
    const createSecond = new Promise(resolve => sdk.createJSONFile('second', [2], resolve));
    const read = new Promise(resolve => sdk.readJSONFile('first', resolve));
    assert.deepEqual(socket.requests.map(request => request.action), ['init_user', 'create_json_file', 'read_json_file']);
    socket.reply({ action: 'return_read_json_file', data: '{"a":1}' });
    assert.deepEqual(await read, { action: 'return_read_json_file', data: '{"a":1}' });
    socket.reply({ action: 'return_create_json_file', result: true });
    assert.deepEqual(await createFirst, { action: 'return_create_json_file', result: true });
    const second = socket.requests.at(-1);
    assert.deepEqual(second.data, { filename: 'second', data: [2] });
    socket.reply({ action: 'return_create_json_file', requestId: second.requestId, result: false });
    assert.deepEqual(await createSecond, { action: 'return_create_json_file', result: false });
});

test('failed uploads cancel their own transfer and disconnected requests reject', async t => {
    const { sdk, socket } = connect(t);
    let transferId;
    socket.onSend = request => {
        if (request.operation === 'upload_begin') {
            transferId = request.requestId;
            socket.succeed(request);
        } else if (request.operation === 'upload_chunk') {
            socket.fail(request, 'STORAGE_ERROR');
        }
    };
    await assert.rejects(sdk.createFile(new Blob(['some bytes']), { filename: 'interrupted.txt' }), { code: 'STORAGE_ERROR' });
    assert.equal(socket.requests.at(-1).operation, 'transfer_end');
    assert.deepEqual(socket.requests.at(-1).data, { transferId });
    const reading = sdk.readFile('another');
    const listing = sdk.listFiles();
    const disconnected = Promise.all([
        assert.rejects(reading, /WebSocket disconnected/),
        assert.rejects(listing, /WebSocket disconnected/)
    ]);
    sdk.disconnect();
    await disconnected;
    await assert.rejects(sdk.listFiles(), /WebSocket not connected/);
});

test('times out unsupported operations and ignores late results without consuming later responses', async t => {
    const { sdk, socket } = connect(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const initial = sdk.listFiles();
    const first = socket.requests.at(-1);
    const timedOut = assert.rejects(initial, { code: 'TIMEOUT' });
    t.mock.timers.tick(15_000);
    await timedOut;

    const next = sdk.listFiles();
    const second = socket.requests.at(-1);
    socket.succeed(first, { files: ['wrong'], cursor: null });
    socket.succeed(second, { files: [], cursor: null });
    assert.deepEqual(await next, []);
});
