"""Historical Docker provisioning and API helpers. New deployments use Pi RPC."""
import json
import os
from pathlib import Path
import secrets
import shlex
import string
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request

BASE = os.environ.get('RC_URL', 'https://rocket.codimeo.com').rstrip('/')
HEADERS = {
    'X-User-Id': os.environ.get('RC_USER_ID', ''),
    'X-Auth-Token': os.environ.get('RC_AUTH_TOKEN', ''),
    'Content-Type': 'application/json',
}


def call(path, body=None, **query):
    if not HEADERS['X-User-Id'] or not HEADERS['X-Auth-Token']:
        sys.exit('Rocket.Chat administrator credentials are unavailable')
    url = BASE + '/api/v1/' + path
    if query:
        url += '?' + urllib.parse.urlencode(query)
    request = urllib.request.Request(
        url, headers=HEADERS,
        data=json.dumps(body).encode() if body is not None else None,
    )
    try:
        with urllib.request.urlopen(request, timeout=45) as response:
            data = json.load(response)
    except urllib.error.HTTPError as error:
        sys.exit(f'API failed: {path}, HTTP {error.code}')
    if data.get('success') is False:
        sys.exit(f'API failed: {path}')
    return data


REMOTE = r"""
import os,sys,json,pathlib,subprocess,hashlib,base64
p=json.load(sys.stdin)
root=pathlib.Path.home()/'rocketchat'/'homelab-bot'
existing=subprocess.check_output(['docker','ps','-a','--format','{{.Names}}'],text=True).splitlines()
if root.exists() or 'homelab-bot' in existing:
    sys.exit('Remote resource collision; stopped')
root.mkdir(mode=0o700)
(root/'state').mkdir(mode=0o700)
(root/'src').mkdir(mode=0o700)
fd=os.open(root/'src'/'worker.mjs',os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
with os.fdopen(fd,'w') as f:f.write(p['source'])
fd=os.open(root/'src'/'ai.mjs',os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
with os.fdopen(fd,'w') as f:f.write(p['aiSource'])
config={'url':'http://rocketchat:3000','userId':p['userId'],'authToken':p['authToken']}
fd=os.open(root/'config.json',os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
with os.fdopen(fd,'w') as f:json.dump(config,f)
h=base64.b64encode(hashlib.sha256(p['authToken'].encode()).digest()).decode()
# Add one dedicated token to the newly created bot. Do not log in or change global 2FA.
script='''const d=db.getSiblingDB("rocketchat"); const uid=UID;
const u=d.users.findOne({_id:uid,username:"botty",roles:["bot"]});
if(!u || (u.services?.resume?.loginTokens||[]).length) {quit(12);}
const result=d.users.updateOne({_id:uid,username:"botty",roles:["bot"]},{$push:{"services.resume.loginTokens":{hashedToken:HASH,type:"personalAccessToken",createdAt:new Date(),lastTokenPart:PART,name:"homelab-bot-worker",bypassTwoFactor:true}}});
if(result.modifiedCount!==1){quit(13);}
'''.replace('UID',json.dumps(p['userId'])).replace('HASH',json.dumps(h)).replace('PART',json.dumps(p['authToken'][-6:]))
r=subprocess.run(['docker','exec','-i','rocketchat-mongodb-1','mongosh','--quiet'],input=script,text=True,capture_output=True)
if r.returncode:
    print('BOT_TOKEN_PROVISION_FAILED');sys.exit(1)
print('BOT_CREDENTIALS_STORED_SECURELY')
image=json.loads(subprocess.check_output(['docker','inspect','rocketchat-rocketchat-1'],text=True))[0]['Image']
security=json.loads(subprocess.check_output(['docker','info','--format','{{json .SecurityOptions}}'],text=True))
# In rootless Docker, container UID 0 maps to the unprivileged host account.
container_user='0:0' if 'name=rootless' in security else str(os.getuid())+':'+str(os.getgid())
cmd=['docker','run','-d','--pull','never','--name','homelab-bot','--restart','unless-stopped',
     '--network','rocketchat_default','--user',container_user,
     '--read-only','--cap-drop','ALL','--security-opt','no-new-privileges',
     '--pids-limit','64','--memory','128m','--cpus','0.25',
     '--log-opt','max-size=5m','--log-opt','max-file=2',
     '--mount',f'type=bind,src={root}/config.json,dst=/run/bot/config.json,readonly',
     '--mount',f'type=bind,src={root}/src,dst=/opt/bot,readonly',
     '--mount',f'type=bind,src={root}/state,dst=/var/lib/bot',
     '--entrypoint','node',image,'/opt/bot/worker.mjs']
r=subprocess.run(cmd,capture_output=True,text=True)
if r.returncode:
    print('BOT_DEPLOYMENT_FAILED');sys.exit(1)
print('BOT_WORKER_DEPLOYED')
"""


def main():
    sys.exit('Legacy Docker provisioning is retired. See README.md for the Pi RPC service configuration.')


def _legacy_docker_setup():
    users = call('users.list', count=100)
    if len(users.get('users', [])) != users.get('total'):
        sys.exit('Incomplete user collision check')
    if any(
        user.get('username') == 'botty'
        or any(email.get('address') == 'botty@chain-it.com' for email in user.get('emails', []))
        for user in users['users']
    ):
        sys.exit('Bot account collision; stopped')
    rooms = call('rooms.adminRooms', count=100)
    if len(rooms.get('rooms', [])) != rooms.get('total'):
        sys.exit('Incomplete room collision check')
    if any(room.get('name') in ['bot-test', 'bot-test-membership'] for room in rooms['rooms']):
        sys.exit('Test room collision; stopped')
    for key in ['Accounts_ManuallyApproveNewUsers', 'Accounts_EmailVerification']:
        if call('settings/' + key).get('value') is not False:
            sys.exit('Email safety precondition changed; stopped')
    password = 'aA9!' + ''.join(secrets.choice(string.ascii_letters + string.digits + '!@#$%') for _ in range(44))
    # Omit active. The activation setter sends email even for an already-active user.
    user = call('users.create', {
        'username': 'botty', 'email': 'botty@chain-it.com', 'name': 'HomeLab Bot',
        'password': password, 'roles': ['bot'], 'joinDefaultChannels': False,
        'sendWelcomeEmail': False, 'verified': True, 'requirePasswordChange': False,
        'setRandomPassword': False,
    })['user']
    del password
    if user.get('roles') != ['bot'] or not user.get('active'):
        sys.exit('Unexpected bot permissions or activation; stopped')
    print('BOT_ACCOUNT_CREATED', user['_id'], flush=True)
    call('users.setPreferences', {
        'userId': user['_id'],
        'data': {'emailNotificationMode': 'nothing', 'receiveLoginDetectionEmail': False},
    })
    payload = {
        'userId': user['_id'], 'authToken': secrets.token_urlsafe(48),
        'source': Path(__file__).with_name('worker.mjs').read_text(),
        'aiSource': Path(__file__).with_name('ai.mjs').read_text(),
    }
    result = subprocess.run(
        ['ssh', '-o', 'RemoteCommand=none', '-o', 'RequestTTY=no',
         'mac-ubuntu-server-2.local', 'python3 -c ' + shlex.quote(REMOTE)],
        input=json.dumps(payload), text=True, capture_output=True,
    )
    allowed = {
        'BOT_CREDENTIALS_STORED_SECURELY', 'BOT_TOKEN_PROVISION_FAILED',
        'BOT_DEPLOYMENT_FAILED', 'BOT_WORKER_DEPLOYED',
    }
    for line in result.stdout.splitlines():
        if line in allowed:
            print(line)
    if result.returncode:
        sys.exit('Remote provisioning failed; stopped without retrying creation')
    group = call('groups.create', {
        'name': 'bot-test', 'members': ['botty', 'nizarayed'], 'excludeSelf': False,
        'extraData': {'broadcast': False, 'encrypted': False},
    })['group']
    print('PRIVATE_TEST_ROOM_CREATED', group['_id'])


if __name__ == '__main__':
    main()
