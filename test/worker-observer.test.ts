import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkerBridge, workerTaskAllowed } from '../src/worker-bridge.js';
import { WorkerQueue } from '../src/worker-queue.js';
import { WorkerService } from '../src/worker-service.js';
import { ConversationLinks } from '../src/conversation-links.js';
import { State } from '../src/state.js';
import { sessionKey, type MatrixEvent } from '../src/bridge.js';

const owner = '@alice:test', bot = '@worker:test', observer = '@dyngy:test', stranger = '@eve:test';
// An observer without the speaker grant: sees everything but cannot address the agent.
const mute = '@mute:test';
const home = '!home:test', room = '!team:test';
const event = (id: string, body: string, sender: string, mentions?: string[]): MatrixEvent => ({
  type: 'm.room.message', event_id: id, sender, origin_server_ts: Date.now(),
  content: { msgtype: 'm.text', body, ...(mentions && { 'm.mentions': { user_ids: mentions } }) } });

const stateEvent = (type: string, content: Record<string, unknown>) => ({ type, state_key: '', content });
const member = (id: string) => ({ type: 'm.room.member', state_key: id, event_id: '$join' + id,
  origin_server_ts: Date.now(), content: { membership: 'join' } });
const baseState = [stateEvent('m.room.encryption', { algorithm: 'm.megolm.v1.aes-sha2' }),
  stateEvent('m.room.join_rules', { join_rule: 'invite' }),
  stateEvent('m.room.history_visibility', { history_visibility: 'joined' })];

function fixture(t: { after(fn: () => void): void }, opts: { requireMention?: boolean } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'worker-observer-')));
  const state = new State(join(dir, 'state.json'));
  state.update(sessionKey(home, event('$anchor', '', owner)), { grok: 'shared-session' });
  const path = join(dir, 'links.json');
  writeFileSync(path, JSON.stringify({ version: 1,
    agents: [{ bot, owner, home, session: 'shared-session' }],
    rooms: [{ room, owner, bots: [bot], observers: [observer, mute], speakers: [observer],
      ...(opts.requireMention !== undefined && { requireMention: opts.requireMention }) }] }));
  const links = new ConversationLinks(path, join(dir, 'history.json'),
    [{ userId: bot, kind: 'grok', name: 'Worker', accessToken: 'test' }], state, owner);
  const queue = new WorkerQueue(join(dir, 'queue.sqlite'));
  // The rooms differ in membership: the shared one has observers, the owner DM does not.
  const roomState = [...baseState, member(owner), member(bot), member(observer), member(mute)];
  const homeState = [...baseState, member(owner), member(bot)];
  const service = new WorkerService(queue, join(dir, 'uploads'), 1000, {
    allowed: task => workerTaskAllowed(task, { bot, links, state, stopping: () => false, allowed: async () => true }),
    receive: async () => undefined,
    prompt: task => links.prompt(bot, task.room, task.event, task.event.content?.body ?? ''),
    prepare: async () => [], send: async () => '$sent', report: error => { throw error; },
  });
  const control: string[] = [];
  const inbox = new WorkerBridge({ botId: bot, links, authorized: sender => [owner, observer].includes(sender),
    privateRoom: async (target: string, sender: string) => links.allowed(bot, target, sender,
      async () => (target === room ? roomState : homeState) as never),
    queue, service, state, since: 1, reply: async (_r, _e, text) => { control.push(text); } });
  t.after(() => { service.stop(); queue.close(); rmSync(dir, { recursive: true, force: true }); });
  return { inbox, queue, service, links, control };
}

test('an observer who mentions the worker starts a turn, unaddressed chat does not', async t => {
  const f = fixture(t);
  await f.inbox.handle(room, event('$chat', 'just talking to alice', observer));
  assert.equal(f.queue.list().length, 0);
  await f.inbox.handle(room, event('$ask', 'worker, help me with vdd3d', observer, [bot]));
  assert.equal(f.queue.list().length, 1);
  // A task from the observer passes the access check and is handed to the worker.
  const claimed = await f.service.claim();
  assert.equal(claimed!.sender, observer);
  assert.equal(claimed!.type, 'shared');
  assert.match(claimed!.text, /worker, help me with vdd3d/);
});

test('an observer without the speaker grant keeps no authority over the worker', async t => {
  const f = fixture(t);
  await f.inbox.handle(room, event('$mute', 'worker, do this for me', mute, [bot]));
  assert.equal(f.queue.list().length, 0);
  assert.deepEqual(f.control, []); // the bot does not answer an observer without the speaker grant

  assert.throws(() => f.links.key(bot, room, event('$mute2', 'x', mute)), /not linked/);
  // But their message is visible to the agent as shared-room context.
  await f.inbox.handle(room, event('$ask', 'worker, help', observer, [bot]));
  const claimed = await f.service.claim();
  assert.match(claimed!.text, /worker, do this for me/);
});

test('an unaddressed speaker message is acknowledged once and stays out of the queue', async t => {
  const f = fixture(t);
  await f.inbox.handle(room, event('$plain', 'anybody here?', observer));
  assert.equal(f.queue.list().length, 0);
  assert.equal(f.control.length, 1);
  assert.match(f.control[0], /only messages that mention it/);
  assert.match(f.control[0], /Queued: 0\. Working: 0/);
  // The hint does not repeat on every message, or the room would drown in hints.
  await f.inbox.handle(room, event('$plain2', 'hello?', observer));
  assert.equal(f.control.length, 1);
  assert.equal(f.queue.list().length, 0);
});

test('a speaker can ask the connector whether the agent is busy', async t => {
  const f = fixture(t);
  await f.inbox.handle(room, event('$ask', 'worker, help', observer, [bot]));
  await f.inbox.handle(room, event('$status', '!status', observer));
  assert.equal(f.queue.list().length, 1); // the command did not become a task
  assert.equal(f.control.length, 1);
  assert.match(f.control[0], /Queued: 1\. Working: 0/);
  // Other commands from a speaker are neither executed nor acknowledged.
  await f.inbox.handle(room, event('$reset2', '!reset', observer));
  assert.equal(f.control.length, 1);
  assert.equal(f.queue.list().length, 1);
});

test('an edited speaker message gets no mention hint', async t => {
  const f = fixture(t);
  const edit = event('$edit', 'anybody here?', observer);
  edit.content!['m.relates_to'] = { rel_type: 'm.replace', event_id: '$plain' };
  await f.inbox.handle(room, edit);
  assert.equal(f.queue.list().length, 0);
  assert.deepEqual(f.control, []); // an edit is not a task, and the mention advice is out of place too
});

test('requireMention=false never produces a mention hint', async t => {
  const f = fixture(t, { requireMention: false });
  const edit = event('$edit2', 'hmm', observer);
  edit.content!['m.relates_to'] = { rel_type: 'm.replace', event_id: '$x' };
  await f.inbox.handle(room, edit);
  await f.inbox.handle(room, event('$cmd', '!reset', observer));
  assert.deepEqual(f.control, []);
});

test('requireMention=false lets every speaker message start a turn', async t => {
  const f = fixture(t, { requireMention: false });
  await f.inbox.handle(room, event('$free', 'just asking', observer));
  assert.equal(f.queue.list().length, 1);
  assert.deepEqual(f.control, []);
  // Commands stay owner-only even in this mode.
  await f.inbox.handle(room, event('$cmd', '!cancel', observer));
  assert.equal(f.queue.list().length, 1);
  assert.deepEqual(f.control, []);
});

test('observer commands and unconfigured senders never reach the worker', async t => {
  const f = fixture(t);
  await f.inbox.handle(room, event('$cancel', '!cancel', observer, [bot]));
  assert.equal(f.queue.list().length, 0);
  assert.deepEqual(f.control, []); // the observer's command is not executed
  await f.inbox.handle(room, event('$reset', '!reset', observer, [bot]));
  assert.equal(f.queue.list().length, 0);
  await f.inbox.handle(room, event('$eve', 'let me in', stranger, [bot]));
  assert.equal(f.queue.list().length, 0);
});

test('the owner keeps full control of the shared room', async t => {
  const f = fixture(t);
  await f.inbox.handle(room, event('$task', 'do this', owner));
  assert.equal(f.queue.list().length, 1);
  await f.inbox.handle(room, event('$stop', '!cancel', owner));
  assert.equal(f.control.length, 1);
  assert.equal(f.queue.list()[0].status, 'cancelled');
});

test('the owner DM still works with links enabled and stays closed to observers', async t => {
  const f = fixture(t);
  await f.inbox.handle(home, event('$intruder', 'hi worker', observer, [bot]));
  assert.equal(f.queue.list().length, 0);
  await f.inbox.handle(home, event('$dm', 'private question', owner));
  assert.equal(f.queue.list().length, 1);
  const claimed = await f.service.claim();
  assert.equal(claimed!.room, home);
  assert.equal(claimed!.type, 'private');
  assert.match(claimed!.text, /private question/);
});
