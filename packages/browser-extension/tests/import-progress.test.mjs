import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { checkedImportTicket, finishImport, importEventTicketPath, importReceiptPath } from '../src/import-progress.js';

const id = 'a5ede0ff-a0bc-4a8b-b7ac-0edd79158e6f';
const operationId = '53e3c1cf-b9b9-4c4f-ad33-5622a6fd92c4';
const pending = { id, operationId, status: 'processing' };
const document = { id: 'abc', name: 'Essay' };
const workerUrl = 'https://worker.example.test/v1/operations/' + operationId + '/events?token=worker-ticket';

test('constructs authorized import API paths from typed IDs, not returned links', () => {
  assert.equal(importReceiptPath(id), '/uploads/' + id);
  assert.equal(importEventTicketPath(id, operationId), '/uploads/' + id + '/event-ticket?opId=' + operationId);
  assert.throws(() => importReceiptPath(id + '/../documents'), /invalid import receipt/);
  assert.throws(() => importEventTicketPath(id, 'https://worker.example.test'), /invalid import operation/);
  assert.throws(() => checkedImportTicket(operationId, { operationId, url: workerUrl.replace('/events', '/audio') }), /invalid worker event/);
  assert.throws(() => checkedImportTicket(operationId, { operationId: id, url: workerUrl }), /invalid worker event/);
  assert.throws(() => checkedImportTicket(operationId, { operationId, url: workerUrl.replace('https:', 'http:') }), /invalid worker event/);
  assert.deepEqual(checkedImportTicket(operationId, { operationId, url: workerUrl }), { operationId, url: workerUrl });
});

test('reads the upload receipt once after a worker terminal event and never resubmits', async () => {
  const reads = [];
  let events;
  let open;
  let stopped = 0;
  const result = finishImport(pending, {
    readStatus: async uuid => { reads.push(['status', uuid]); return { status: 'ready', document }; },
    readTicket: async (uuid, opId) => { reads.push(['ticket', uuid, opId]); return { url: workerUrl, operationId }; },
    subscribe: (ticket, handlers) => { open = ticket; events = handlers; return () => { stopped++; }; },
  });
  assert.deepEqual(await open(), { url: workerUrl, operationId });
  events.onSnapshot({}, { status: 'running' });
  assert.deepEqual(reads, [['ticket', id, operationId]]);
  events.onSnapshot({}, { status: 'succeeded' });
  events.onSnapshot({}, { status: 'succeeded' });
  assert.deepEqual(await result, document);
  assert.deepEqual(reads, [['ticket', id, operationId], ['status', id]]);
  assert.equal(stopped, 1);
});

test('a lost live stream checks the original receipt once and keeps pending if needed', async () => {
  let checked = 0;
  let stopped = 0;
  await assert.rejects(finishImport(pending, {
    readStatus: async () => { checked++; return pending; },
    readTicket: async () => { throw new Error('not needed'); },
    subscribe: (_ticket, next) => {
      queueMicrotask(() => next.onError(new Error('lost worker')));
      return () => { stopped++; };
    },
  }), /still processing/);
  assert.equal(checked, 1);
  assert.equal(stopped, 1);
});

test('closing the view stops the stream without restarting or reading the import', async () => {
  const controller = new AbortController();
  let stopped = false;
  const completion = finishImport(pending, {
    readStatus: () => assert.fail('No status reads when unmounted'),
    readTicket: () => assert.fail('No ticket requested in this test'),
    signal: controller.signal,
    subscribe: () => () => { stopped = true; },
  });
  controller.abort();
  await assert.rejects(completion, { name: 'AbortError' });
  assert.equal(stopped, true);
});

test('closing during the final receipt lookup ignores its late success', async () => {
  const controller = new AbortController();
  let completeRead;
  let events;
  let stopped = 0;
  const result = finishImport(pending, {
    readStatus: () => new Promise(resolve => { completeRead = resolve; }),
    readTicket: () => assert.fail('No ticket requested in this test'),
    subscribe: (_ticket, handlers) => { events = handlers; return () => { stopped++; }; },
    signal: controller.signal,
  });
  events.onSnapshot({}, { status: 'succeeded' });
  controller.abort();
  completeRead({ status: 'ready', document });
  await assert.rejects(result, { name: 'AbortError' });
  assert.equal(stopped, 1);
});
