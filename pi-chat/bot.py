#!/usr/bin/env python3
"""Rocket.Chat room listener for the existing tool-free Pi service."""

import argparse
import datetime as dt
import hashlib
import json
import logging
import os
from pathlib import Path
import queue
import sqlite3
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

LOG = logging.getLogger('pi-chat')
FAMILIES = {'c': 'channels', 'p': 'groups', 'd': 'im'}
MAX_MEMBERS = 1000
PAGE = 50
REPLY_LIMIT = 4000
PRESENCE_LEASE = 180


class ProtocolError(Exception):
    pass


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def utc_now():
    return dt.datetime.now(dt.timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def scope_key(kind, members):
    return hashlib.sha256(json.dumps([kind, sorted(members or ())]).encode()).hexdigest()


def addressed(kind, message, bot_id, members=None):
    sender = (message.get('u') or {}).get('_id')
    text = message.get('msg')
    if (not sender or sender == bot_id or message.get('bot') or message.get('t') or message.get('e2e')
            or not isinstance(text, str) or not text.strip() or text.lstrip().startswith('/')):
        return False
    mention = any(isinstance(item, dict) and item.get('_id') == bot_id for item in (message.get('mentions') or []))
    if kind == 'c':
        return mention
    if kind not in {'d', 'p'} or not members or bot_id not in members or sender not in members:
        return False
    if kind == 'd':
        return len(members) == 2
    return len(members) == 2 or mention


class Api:
    def __init__(self, base, user_id, token, command_path=None):
        url = urllib.parse.urlsplit(base)
        if url.scheme != 'https' or not url.netloc or url.username or url.password or url.path.rstrip('/') or url.query or url.fragment:
            raise ProtocolError('invalid HTTPS endpoint')
        self.base = base.rstrip('/')
        self.user_id = user_id
        self.headers = {'X-User-Id': user_id, 'X-Auth-Token': token}
        self.command_path = command_path
        if command_path and (not command_path.startswith('/api/apps/public/') or any(c in command_path for c in '?\n\r#')):
            raise ProtocolError('invalid command endpoint')
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())

    def request(self, path, *, query=None, data=None, headers=None):
        url = self.base + path + ('?' + urllib.parse.urlencode(query) if query else '')
        payload = None if data is None else json.dumps(data).encode()
        req = urllib.request.Request(url, data=payload, headers={'Accept': 'application/json', 'Content-Type': 'application/json', **(headers or {})})
        with self.opener.open(req, timeout=12) as res:
            body = json.load(res)
        if not isinstance(body, dict) or body.get('success') is False:
            raise ProtocolError('request failed')
        return body

    def call(self, endpoint, query=None, data=None):
        return self.request('/api/v1/' + endpoint, query=query, data=data, headers=self.headers)

    def rooms(self):
        subscriptions = self.call('subscriptions.get')['update']
        rooms = self.call('rooms.get')['update']
        joined = {item['rid']: item.get('t') for item in subscriptions if not item.get('archived')}
        return {room['_id']: room['t'] for room in rooms
                if room.get('t') in FAMILIES and joined.get(room.get('_id')) == room['t']
                and not (room.get('encrypted') or room.get('archived') or room.get('ro'))}

    def members(self, rid, kind):
        if kind == 'c':
            return None
        offset = 0
        members = set()
        expected = None
        while True:
            page = self.call(FAMILIES[kind] + '.members', {'roomId': rid, 'count': 50, 'offset': offset})
            total, result = page['total'], page['members']
            if expected is None:
                expected = total
            ids = {user['_id'] for user in result}
            if (not isinstance(total, int) or total != expected or not 1 <= total <= MAX_MEMBERS
                    or len(ids) != len(result) or ids & members or (not result and offset < total)):
                raise ProtocolError('inconsistent membership')
            members.update(ids)
            offset += len(result)
            if offset >= total:
                if offset != total or self.user_id not in members:
                    raise ProtocolError('inconsistent membership')
                return members

    def human(self, user_id):
        user = self.call('users.info', {'userId': user_id})['user']
        return user.get('_id') == user_id and user.get('type') != 'bot' and 'bot' not in (user.get('roles') or ())

    def history(self, rid, kind, oldest, latest):
        offset = 0
        while True:
            result = self.call(FAMILIES[kind] + '.history', {
                'roomId': rid, 'oldest': oldest, 'latest': latest, 'inclusive': 'true', 'count': PAGE,
                'offset': offset, 'sort': '{"ts":1,"_id":1}', 'showThreadMessages': 'true',
            })['messages']
            yield from result
            if len(result) < PAGE:
                break
            offset += len(result)

    def reply(self, rid, source, text):
        message = {'_id': hashlib.sha256(f'pi-chat:{rid}:{source["_id"]}'.encode()).hexdigest()[:32], 'rid': rid, 'msg': text[:REPLY_LIMIT]}
        if source.get('tmid'):
            message['tmid'] = source['tmid']
        self.call('chat.sendMessage', data={'message': message})

    def resets(self):
        if not self.command_path:
            return []
        return self.request(self.command_path, headers=self.headers)['requests']

    def ack_reset(self, rid, event_id):
        self.request(self.command_path, data={'room': rid, 'id': event_id}, headers=self.headers)


class Presence:
    """Keep one connection-driven presence session only while the listener is ready."""

    def __init__(self, api, clock=time.monotonic):
        self.api = api
        self.clock = clock
        self.ready_until = 0

    def update(self, ready):
        self.ready_until = self.clock() + PRESENCE_LEASE if ready else 0

    def ready(self):
        return self.ready_until > self.clock()

    def _send(self, ws, **message):
        ws.send(json.dumps(message))

    def _receive(self, ws, timeout_error):
        try:
            raw = ws.recv()
        except timeout_error:
            return {}
        if not raw:
            raise ProtocolError('presence socket closed')
        message = json.loads(raw)
        if message.get('msg') == 'ping':
            args = {'id': message['id']} if 'id' in message else {}
            self._send(ws, msg='pong', **args)
        return message

    def _wait(self, ws, timeout_error, predicate):
        deadline = self.clock() + 10
        while self.ready() and self.clock() < deadline:
            message = self._receive(ws, timeout_error)
            if message.get('msg') == 'failed':
                break
            if predicate(message):
                return message
        raise ProtocolError('presence handshake did not finish')

    def _connect_session(self, ws, timeout_error):
        self._send(ws, msg='connect', version='1', support=['1'])
        self._wait(ws, timeout_error, lambda m: m.get('msg') == 'connected')
        self._send(ws, msg='method', method='login', id='presence-login',
                   params=[{'resume': self.api.headers['X-Auth-Token']}])
        result = self._wait(ws, timeout_error, lambda m: m.get('msg') == 'result' and m.get('id') == 'presence-login')
        if result.get('error') or (result.get('result') or {}).get('id') != self.api.user_id:
            raise ProtocolError('presence authentication failed')

    def _heartbeat(self, ws, timeout_error):
        next_ping = self.clock() + 15
        pending = None
        deadline = None
        while self.ready():
            now = self.clock()
            if pending is None and now >= next_ping:
                pending = uuid.uuid4().hex
                deadline = now + 30
                self._send(ws, msg='ping', id=pending)
            if pending is not None and now >= deadline:
                raise ProtocolError('presence heartbeat expired')
            message = self._receive(ws, timeout_error)
            if pending is not None and message.get('msg') == 'pong' and message.get('id') == pending:
                pending = None
                next_ping = self.clock() + 15

    def start(self):
        import websocket

        def run():
            url = 'wss://' + self.api.base.removeprefix('https://') + '/websocket'
            host = urllib.parse.urlsplit(self.api.base).hostname
            while True:
                if self.ready():
                    ws = None
                    try:
                        ws = websocket.create_connection(url, timeout=3, origin=self.api.base, http_no_proxy=[host])
                        self._connect_session(ws, websocket.WebSocketTimeoutException)
                        self._heartbeat(ws, websocket.WebSocketTimeoutException)
                    except Exception as error:
                        if self.ready():
                            LOG.warning('Presence session failed: %s', type(error).__name__)
                    finally:
                        if ws is not None:
                            try:
                                ws.close(timeout=2)
                            except Exception:
                                pass
                time.sleep(2)

        threading.Thread(target=run, daemon=True, name='rocket-presence').start()


class Store:
    def __init__(self, root):
        self.root = Path(root).resolve()
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        if self.root.stat().st_mode & 0o077:
            raise ProtocolError('state directory is not private')
        self.db = sqlite3.connect(self.root / 'state.sqlite')
        self.db.executescript('''
            CREATE TABLE IF NOT EXISTS rooms (id TEXT PRIMARY KEY, scope TEXT NOT NULL, generation TEXT NOT NULL, active INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS processed (room TEXT NOT NULL, id TEXT NOT NULL, ts TEXT NOT NULL, PRIMARY KEY(room, id));
            CREATE TABLE IF NOT EXISTS resets (room TEXT PRIMARY KEY, id TEXT NOT NULL);
        ''')

    def room(self, rid, scope, force=False):
        old = self.db.execute('SELECT scope, generation, active FROM rooms WHERE id = ?', (rid,)).fetchone()
        if not force and old and old[0] == scope and old[2]:
            generation = old[1]
        else:
            generation = uuid.uuid4().hex
            self.db.execute('INSERT INTO rooms VALUES (?, ?, ?, 1) ON CONFLICT(id) DO UPDATE SET scope=excluded.scope, generation=excluded.generation, active=1', (rid, scope, generation))
        return self.root / 'sessions' / hashlib.sha256(rid.encode()).hexdigest() / generation

    def drop_unjoined(self, joined):
        for (rid,) in self.db.execute('SELECT id FROM rooms WHERE active=1').fetchall():
            if rid not in joined:
                self.db.execute('UPDATE rooms SET active=0 WHERE id=?', (rid,))
        self.db.commit()

    def take_message(self, rid, mid, ts):
        with self.db:
            return self.db.execute('INSERT OR IGNORE INTO processed VALUES (?, ?, ?)', (rid, mid, ts)).rowcount == 1

    def prune(self, born):
        with self.db:
            self.db.execute('DELETE FROM processed WHERE ts < ?', (born,))

    def reset(self, rid, scope, event_id):
        with self.db:
            if self.db.execute('SELECT id FROM resets WHERE room=?', (rid,)).fetchone() == (event_id,):
                return False
            self.room(rid, scope, force=True)
            self.db.execute('INSERT INTO resets VALUES (?, ?) ON CONFLICT(room) DO UPDATE SET id=excluded.id', (rid, event_id))
            return True


def assistant_text(messages):
    if not isinstance(messages, list) or not messages:
        return ''
    item = messages[-1]
    if item.get('role') != 'assistant' or item.get('stopReason') in {'error', 'aborted'}:
        return ''
    return ''.join(part.get('text', '') for part in item.get('content', []) if part.get('type') == 'text').strip()


class Pi:
    def __init__(self, binary, cwd, provider=None, model=None):
        self.binary, self.cwd, self.provider, self.model = binary, cwd, provider, model

    def _env(self):
        return {key: value for key, value in os.environ.items() if not key.startswith('RC_')}

    def auth_ready(self):
        if not self.provider:
            return False
        try:
            result = subprocess.run([self.binary, 'auth', 'check', '--provider', self.provider, '--no-refresh'],
                                    cwd=self.cwd, env=self._env(), stdin=subprocess.DEVNULL,
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15)
            return result.returncode == 0
        except (OSError, subprocess.TimeoutExpired):
            return False

    def ask(self, directory, prompt):
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        args = [self.binary, '--mode', 'rpc', '--session-dir', str(directory), '--continue',
                '--no-tools', '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-context-files',
                '--append-system-prompt', 'You are a Rocket.Chat assistant. Answer as a concise chat reply. You have no tools.']
        if self.provider:
            args += ['--provider', self.provider]
        if self.model:
            args += ['--model', self.model]
        proc = subprocess.Popen(args, cwd=self.cwd, env=self._env(), stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        records = queue.Queue()

        def read():
            try:
                for line in proc.stdout:
                    try:
                        records.put(json.loads(line))
                    except ValueError:
                        continue
            finally:
                records.put(None)

        thread = threading.Thread(target=read, daemon=True)
        thread.start()
        deadline = time.monotonic() + 120

        def send(command, **data):
            request_id = uuid.uuid4().hex
            proc.stdin.write((json.dumps({'id': request_id, 'type': command, **data}) + '\n').encode())
            proc.stdin.flush()
            return request_id

        try:
            state = send('get_state')
            requested = None
            answer = ''
            while time.monotonic() < deadline:
                item = records.get(timeout=max(0.01, deadline - time.monotonic()))
                if item is None:
                    break
                if item.get('type') == 'response':
                    if item.get('id') == state:
                        path = (item.get('data') or {}).get('sessionFile')
                        if not item.get('success') or not path or Path(path).resolve().parent != directory.resolve():
                            raise ProtocolError('Pi session escaped its room directory')
                        requested = send('prompt', message=prompt)
                    elif item.get('id') == requested and (not item.get('success') or (item.get('data') or {}).get('disposition') == 'handled'):
                        raise ProtocolError('Pi rejected the prompt')
                elif requested and item.get('type') == 'agent_end':
                    answer = assistant_text(item.get('messages'))
                elif requested and item.get('type') == 'agent_settled':
                    return answer
        except queue.Empty as error:
            raise ProtocolError('Pi did not finish in time') from error
        finally:
            proc.stdin.close()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.terminate()
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()
            thread.join(timeout=3)
            proc.stdout.close()
        raise ProtocolError('Pi did not complete the run')


class Listener:
    def __init__(self, api, store, pi):
        self.api, self.store, self.pi = api, store, pi
        self.born = utc_now()
        self.cursors = {}
        self.provider_ready = False

    def process(self, rid, kind, message):
        mid, stamp = message.get('_id'), message.get('ts')
        if message.get('rid') != rid or not isinstance(mid, str) or not isinstance(stamp, str) or stamp < self.born:
            return
        if not self.store.take_message(rid, mid, stamp):
            return
        if kind == 'c' and not addressed(kind, message, self.api.user_id):
            return
        if (message.get('u') or {}).get('_id') == self.api.user_id or message.get('bot') or message.get('t') or message.get('e2e'):
            return
        if self.api.rooms().get(rid) != kind:
            return
        members = self.api.members(rid, kind)
        scope = scope_key(kind, members)
        with self.store.db:
            directory = self.store.room(rid, scope)
        if not addressed(kind, message, self.api.user_id, members) or not self.api.human(message['u']['_id']):
            return
        name = (message.get('u') or {}).get('username') or 'user'
        try:
            answer = self.pi.ask(directory, json.dumps({'sender': name, 'message': message['msg']}, ensure_ascii=False))
        except Exception as error:
            self.provider_ready = False
            LOG.warning('Pi generation failed: %s', type(error).__name__)
            return
        self.provider_ready = bool(answer)
        if not answer or self.api.rooms().get(rid) != kind:
            return
        current_members = self.api.members(rid, kind)
        current_scope = scope_key(kind, current_members)
        if current_scope != scope:
            with self.store.db:
                self.store.room(rid, current_scope)
            return
        if addressed(kind, message, self.api.user_id, current_members):
            self.api.reply(rid, message, answer)
            LOG.info('Reply delivered')

    def reset(self, request, rooms):
        rid, sender, event_id = request['room'], request['sender'], request['id']
        kind = rooms.get(rid)
        if kind and isinstance(event_id, str) and event_id and sender != self.api.user_id:
            members = self.api.members(rid, kind)
            if (kind == 'p' and sender in members) or (kind == 'd' and len(members) == 2 and sender in members) or kind == 'c':
                if self.store.reset(rid, scope_key(kind, members), event_id):
                    LOG.info('Room session reset')
        self.api.ack_reset(rid, event_id)

    def step(self):
        latest = utc_now()
        rooms = self.api.rooms()
        self.store.drop_unjoined(rooms)
        self.cursors = {rid: cursor for rid, cursor in self.cursors.items() if rid in rooms}
        events = {rid: [] for rid in rooms}
        api_ready = True
        try:
            for request in self.api.resets():
                if request['room'] in events:
                    events[request['room']].append((request['ts'], 1, request))
                else:
                    self.api.ack_reset(request['room'], request['id'])
        except Exception as error:
            api_ready = False
            LOG.warning('Slash command check failed: %s', type(error).__name__)
        for rid, kind in rooms.items():
            try:
                oldest = self.cursors.get(rid, self.born)
                events[rid].extend((m['ts'], 0, m) for m in self.api.history(rid, kind, oldest, latest) if isinstance(m.get('ts'), str) and oldest <= m['ts'] <= latest)
                for stamp, control, item in sorted(events[rid], key=lambda event: (event[0], event[1])):
                    if control:
                        if stamp <= latest:
                            self.reset(item, rooms)
                    else:
                        self.process(rid, kind, item)
                self.cursors[rid] = latest
            except Exception as error:
                api_ready = False
                LOG.warning('Room check failed: %s', type(error).__name__)
        return api_ready


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--pi-bin', default=os.environ.get('PI_BIN', 'pi'))
    parser.add_argument('--state', type=Path, default=Path.home() / '.local/state/rocket-chat-pi-bot')
    parser.add_argument('--check', action='store_true')
    args = parser.parse_args()
    os.umask(0o077)
    logging.basicConfig(level=logging.INFO, format='%(levelname)s %(message)s')
    api = Api(os.environ['RC_URL'], os.environ['RC_USER_ID'], os.environ['RC_AUTH_TOKEN'], os.environ.get('RC_RESET_PATH'))
    me = api.call('me')
    if me.get('_id') != api.user_id or me.get('username') != 'rocket-admin-bot':
        raise ProtocolError('unexpected service account')
    if args.check:
        rooms = api.rooms()
        if api.command_path:
            api.resets()
        print(f'Rocket.Chat access verified; eligible rooms: {len(rooms)}; reset integration configured: {bool(api.command_path)}')
        return
    store = Store(args.state)
    pi = Pi(args.pi_bin, Path(__file__).parent, os.environ.get('PI_PROVIDER'), os.environ.get('PI_MODEL'))
    listener = Listener(api, store, pi)
    store.prune(listener.born)
    listener.provider_ready = pi.auth_ready()
    presence = Presence(api)
    presence.start()
    LOG.info('Listener started')
    while True:
        try:
            presence.update(listener.step() and listener.provider_ready)
        except Exception as error:
            presence.update(False)
            LOG.warning('Workspace check failed: %s', type(error).__name__)
        time.sleep(4)


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        LOG.error('Startup failed: %s', type(exc).__name__)
        raise SystemExit(1)
