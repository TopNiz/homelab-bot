import io
import json
from pathlib import Path
import runpy
import tempfile
import unittest
import zipfile

from bot import PRESENCE_LEASE, Listener, Presence, ProtocolError, Store, addressed, assistant_text, scope_key

BOT = 'bot'
ALICE = 'alice'
BOB = 'bob'
TIME = '2099-01-01T00:00:00.000Z'


def message(rid='room', sender=ALICE, mention=False, **other):
    return {'_id': 'message', 'rid': rid, 'ts': TIME, 'u': {'_id': sender, 'username': sender},
            'mentions': [{'_id': BOT}] if mention else [], 'msg': 'Hello', **other}


class Routes(unittest.TestCase):
    def test_public_structured_mention_only(self):
        self.assertFalse(addressed('c', message(msg='@rocket-admin-bot'), BOT))
        self.assertTrue(addressed('c', message(mention=True), BOT))

    def test_direct_is_exactly_two_members(self):
        self.assertTrue(addressed('d', message(), BOT, {BOT, ALICE}))
        self.assertFalse(addressed('d', message(mention=True), BOT, {BOT, ALICE, BOB}))
        self.assertFalse(addressed('d', message(), BOT, {BOT, BOB}))

    def test_private_uses_full_membership(self):
        self.assertTrue(addressed('p', message(), BOT, {BOT, ALICE}))
        self.assertFalse(addressed('p', message(), BOT, {BOT, ALICE, BOB}))
        self.assertTrue(addressed('p', message(mention=True), BOT, {BOT, ALICE, BOB}))
        self.assertFalse(addressed('p', message(mention=True), BOT, {BOT, BOB}))

    def test_ignore_system_bot_encrypted_blank_and_commands(self):
        for item in (message(sender=BOT), message(bot={'i': 'app'}), message(t='uj'),
                     message(e2e='done'), message(msg=' '), message(msg='/new-bot-session')):
            self.assertFalse(addressed('d', item, BOT, {BOT, ALICE}))

    def test_assistant_error_is_not_a_reply(self):
        value = {'role': 'assistant', 'content': [{'type': 'text', 'text': 'ok'}]}
        self.assertEqual(assistant_text([value]), 'ok')
        self.assertEqual(assistant_text([{**value, 'stopReason': 'error'}]), '')


class FakeApi:
    user_id = BOT

    def __init__(self):
        self.joined = {'dm': 'd', 'private': 'p', 'public': 'c'}
        self.membership = {'dm': {BOT, ALICE}, 'private': {BOT, ALICE}}
        self.replies = []
        self.acks = []

    def rooms(self):
        return self.joined.copy()

    def members(self, rid, kind):
        return self.membership.get(rid)

    def human(self, sender):
        return sender in {ALICE, BOB}

    def reply(self, rid, source, answer):
        self.replies.append((rid, answer))

    def ack_reset(self, rid, event_id):
        self.acks.append((rid, event_id))


class FakePi:
    def __init__(self):
        self.histories = {}
        self.after = None

    def ask(self, directory, prompt):
        history = self.histories.setdefault(directory, [])
        history.append(json.loads(prompt)['message'])
        if self.after:
            self.after()
        return '|'.join(history)


class Flow(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store = Store(self.tmp.name)
        self.addCleanup(self.store.db.close)
        self.api, self.pi = FakeApi(), FakePi()
        self.listener = Listener(self.api, self.store, self.pi)

    def send(self, room, mid, content, mention=False):
        self.listener.process(room, self.api.joined[room], message(room, mention=mention, _id=mid, msg=content))

    def test_room_isolation_resume_and_reset(self):
        self.send('dm', 'one', 'DM')
        self.send('private', 'two', 'PRIVATE')
        again = Store(self.tmp.name)
        self.addCleanup(again.db.close)
        self.listener = Listener(self.api, again, self.pi)
        self.send('dm', 'three', 'NEXT')
        self.listener.reset({'room': 'dm', 'sender': ALICE, 'id': 'reset'}, self.api.rooms())
        self.listener.reset({'room': 'dm', 'sender': ALICE, 'id': 'reset'}, self.api.rooms())
        self.send('dm', 'four', 'FRESH')
        self.send('private', 'five', 'NEXT')
        self.assertEqual(self.api.replies, [('dm', 'DM'), ('private', 'PRIVATE'), ('dm', 'DM|NEXT'), ('dm', 'FRESH'), ('private', 'PRIVATE|NEXT')])
        self.assertEqual(len(self.pi.histories), 3)

    def test_membership_change_while_generating_drops_reply_and_rotates(self):
        self.send('private', 'one', 'ORIGINAL')
        self.pi.after = lambda: self.api.membership['private'].add(BOB)
        self.send('private', 'two', 'WITHHELD')
        self.pi.after = None
        self.send('private', 'three', 'NEW', mention=True)
        self.assertEqual(self.api.replies, [('private', 'ORIGINAL'), ('private', 'NEW')])

    def test_unjoined_session_is_not_reused(self):
        self.send('dm', 'one', 'BEFORE')
        with self.store.db:
            original = self.store.room('dm', scope_key('d', {BOT, ALICE}))
        self.store.drop_unjoined({'private': 'p'})
        with self.store.db:
            new = self.store.room('dm', scope_key('d', {BOT, ALICE}))
        self.assertNotEqual(original, new)

    def test_duplicate_and_unmentioned_public_message(self):
        self.send('public', 'one', 'IGNORE')
        self.send('public', 'two', 'HELLO', mention=True)
        self.send('public', 'two', 'HELLO', mention=True)
        self.assertEqual(self.api.replies, [('public', 'HELLO')])

    def test_unauthorized_reset_does_not_change_room(self):
        self.send('dm', 'one', 'BEFORE')
        self.listener.reset({'room': 'dm', 'sender': BOB, 'id': 'denied'}, self.api.rooms())
        self.send('dm', 'two', 'AFTER')
        self.assertEqual(self.api.replies[-1], ('dm', 'BEFORE|AFTER'))


class SocketDouble:
    def __init__(self, inbound, tick):
        self.inbound = iter(inbound)
        self.sent = []
        self.tick = tick

    def send(self, raw):
        self.sent.append(json.loads(raw))

    def recv(self):
        self.tick()
        message = next(self.inbound, None)
        if message is None:
            raise TimeoutError()
        return json.dumps(message)


class PresenceHealth(unittest.TestCase):
    def setUp(self):
        self.now = 1
        api = FakeApi()
        api.headers = {'X-Auth-Token': 'simulation'}
        self.presence = Presence(api, clock=lambda: self.now)

    def tick(self):
        self.now += 3

    def test_ready_status_expires_after_a_stalled_listener(self):
        self.assertFalse(self.presence.ready())
        self.presence.update(True)
        self.assertTrue(self.presence.ready())
        self.now += PRESENCE_LEASE
        self.assertFalse(self.presence.ready())
        self.presence.update(True)
        self.presence.update(False)
        self.assertFalse(self.presence.ready())

    def test_authenticated_ddp_session_answers_server_ping(self):
        self.presence.update(True)
        socket = SocketDouble([{'msg': 'connected'}, {'msg': 'ping', 'id': 'server'},
                               {'msg': 'result', 'id': 'presence-login', 'result': {'id': BOT}}], self.tick)
        self.presence._connect_session(socket, TimeoutError)
        self.assertEqual(socket.sent[0]['msg'], 'connect')
        self.assertEqual(socket.sent[1]['method'], 'login')
        self.assertEqual(socket.sent[-1], {'msg': 'pong', 'id': 'server'})

    def test_wrong_identity_cannot_establish_presence(self):
        self.presence.update(True)
        socket = SocketDouble([{'msg': 'connected'},
                               {'msg': 'result', 'id': 'presence-login', 'result': {'id': ALICE}}], self.tick)
        with self.assertRaises(ProtocolError):
            self.presence._connect_session(socket, TimeoutError)

    def test_unresponsive_socket_is_abandoned(self):
        self.presence.update(True)
        socket = SocketDouble([], self.tick)
        with self.assertRaises(ProtocolError):
            self.presence._heartbeat(socket, TimeoutError)
        self.assertEqual(socket.sent[0]['msg'], 'ping')

    def test_unhealthy_listener_ends_heartbeat(self):
        self.presence.update(True)

        def fail():
            self.presence.update(False)

        socket = SocketDouble([], fail)
        self.presence._heartbeat(socket, TimeoutError)
        self.assertFalse(self.presence.ready())


class Packaging(unittest.TestCase):
    def test_native_app_package(self):
        path = Path(__file__).parent / 'slash-app' / 'package_app.py'
        pack = runpy.run_path(str(path))['package']
        with zipfile.ZipFile(io.BytesIO(pack())) as bundle:
            manifest = json.loads(bundle.read('app.json'))
            self.assertIsNone(bundle.testzip())
            self.assertEqual(set(bundle.namelist()), {'.packagedby', 'app.json', manifest['classFile'], manifest['iconFile'], 'i18n/en.json'})
            self.assertIn(b'new-bot-session', bundle.read(manifest['classFile']))


if __name__ == '__main__':
    unittest.main()
