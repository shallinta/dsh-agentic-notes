#!/usr/bin/env python3
"""Discover local Suiji, obtain consent, and call MCP without printing secrets."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import secrets
import stat
import sys
import urllib.error
import urllib.parse
import urllib.request
import uuid

class ConnectionError(Exception):
    pass

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise ConnectionError('连接入口发生重定向，已停止；不会转发凭据。')

OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())

def home():
    return Path(os.environ.get('DSH_HOME', str(Path.home() / '.dsh'))).expanduser().resolve()

def read_json(file, private=False):
    if file.is_symlink():
        raise ConnectionError('拒绝读取符号链接凭据或连接文件。')
    if private and os.name != 'nt' and stat.S_IMODE(file.stat().st_mode) & 0o077:
        raise ConnectionError('凭据缓存权限过宽，请设为仅当前用户可读写。')
    try:
        value = json.loads(file.read_text(encoding='utf-8'))
        if not isinstance(value, dict):
            raise ConnectionError('本机连接或凭据文件需要 JSON 对象。')
        return value
    except (ValueError, OSError):
        raise ConnectionError('本机连接或凭据文件不可读取。') from None

def save_private(file, value):
    if file.parent.is_symlink() or file.is_symlink():
        raise ConnectionError('拒绝写入符号链接凭据路径。')
    file.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    if os.name != 'nt':
        os.chmod(file.parent, 0o700)
    temp = file.with_name(file.name + '.' + secrets.token_hex(8) + '.tmp')
    try:
        with os.fdopen(os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w', encoding='utf-8') as stream:
            json.dump(value, stream, ensure_ascii=False)
        os.replace(temp, file)
    finally:
        if temp.exists():
            temp.unlink()

def remove_owned(file):
    base = home() / 'agentic-notes' / 'clients'
    if file.parent != base or file.parent.is_symlink() or file.is_symlink():
        raise ConnectionError('拒绝删除不属于连接器的文件。')
    file.unlink(missing_ok=True)

def local_url(value, expected_path):
    if not isinstance(value, str):
        raise ConnectionError('发现信息缺少 URL。')
    parsed = urllib.parse.urlsplit(value)
    if (parsed.scheme not in ('http', 'https') or parsed.hostname not in ('127.0.0.1', '::1')
            or parsed.username or parsed.password or parsed.query or parsed.fragment
            or parsed.path != expected_path):
        raise ConnectionError('发现地址必须是指定路径的本机回环 IP HTTP(S) 地址。')
    try:
        parsed.port
    except ValueError:
        raise ConnectionError('发现地址端口无效。') from None
    return parsed

def http_json(url, data=None, token=None):
    headers = {'Accept': 'application/json'}
    if data is not None:
        headers['Content-Type'] = 'application/json'
    if token:
        headers['Authorization'] = 'Bearer ' + token
    req = urllib.request.Request(url, data=None if data is None else json.dumps(data).encode('utf-8'), headers=headers)
    try:
        with OPENER.open(req, timeout=30) as response:
            raw = response.read()
            return json.loads(raw) if raw else None
    except urllib.error.HTTPError as error:
        # Do not echo arbitrary HTTP response bodies or request headers.
        raise ConnectionError('HTTP ' + str(error.code)) from None
    except (urllib.error.URLError, ValueError, OSError):
        raise ConnectionError('本机随记连接失败；请确认 DSH 正在运行并重新发现地址。') from None

def discover():
    file = home() / 'agentic-notes' / 'connection.json'
    if not file.is_file():
        raise ConnectionError('未发现随记连接信息；请启动 DSH 并启用随记。')
    d = read_json(file)
    if d.get('version') != 1:
        raise ConnectionError('不支持此版本的随记连接协议。')
    try:
        uuid.UUID(d['instanceId'])
        if not isinstance(d['pid'], int) or isinstance(d['pid'], bool) or d['pid'] <= 0:
            raise ValueError()
        if os.name != 'nt':
            os.kill(d['pid'], 0)
    except (ValueError, KeyError, TypeError, ProcessLookupError):
        raise ConnectionError('发现实例或进程已失效；未发送凭据。') from None
    except PermissionError:
        raise ConnectionError('无法确认当前发现实例；未发送凭据。') from None
    paths = {'mcpUrl': '/dsh-agentic-notes/mcp', 'requestUrl': '/dsh-agentic-notes/access', 'connectionUrl': '/dsh-agentic-notes/access/connection'}
    urls = [local_url(d.get(key), value) for key, value in paths.items()]
    if len({(u.scheme, u.hostname, u.port) for u in urls}) != 1:
        raise ConnectionError('发现信息中的地址不属于同一实例。')
    live = http_json(d['connectionUrl'])
    if not isinstance(live, dict) or any(live.get(key) != d.get(key) for key in ('version', 'instanceId', 'pid', *paths)):
        raise ConnectionError('发现信息已过期或实例不匹配；未发送凭据。')
    return d

def rpc(d, token, method, params=None, notification=False):
    payload = {'jsonrpc': '2.0', 'method': method, 'params': params or {}}
    if not notification:
        payload['id'] = str(uuid.uuid4())
    if token and token in json.dumps(payload, ensure_ascii=False):
        raise ConnectionError('请求正文包含 MCP Token，已阻止发送。')
    result = http_json(d['mcpUrl'], payload, token)
    if not notification and (not isinstance(result, dict) or result.get('jsonrpc') != '2.0'):
        raise ConnectionError('MCP 返回了无效协议结果。')
    return result

def initialized(d, token):
    result = rpc(d, token, 'initialize', {'protocolVersion': '2025-06-18', 'capabilities': {}, 'clientInfo': {'name': 'suiji-skill-connector', 'version': '1'}})
    if result.get('result', {}).get('serverInfo', {}).get('name') != 'suiji':
        raise ConnectionError('该入口未返回随记 MCP 身份。')
    rpc(d, token, 'notifications/initialized', notification=True)

def connect(d, client):
    key = hashlib.sha256(client.encode('utf-8')).hexdigest()
    folder = home() / 'agentic-notes' / 'clients'
    cache, pending = folder / (key + '.json'), folder / (key + '.pending.json')
    if cache.exists():
        saved = read_json(cache, private=True)
        token = saved.get('token')
        if saved.get('client') != client or not isinstance(token, str) or not token:
            raise ConnectionError('凭据缓存格式不正确。')
        try:
            initialized(d, token)
            return {'status': 'connected', 'mcpUrl': d['mcpUrl'], 'client': client}, token
        except ConnectionError as error:
            if str(error) != 'HTTP 401':
                raise
            remove_owned(cache)
    saved = read_json(pending, private=True) if pending.exists() else None
    if not saved or saved.get('instanceId') != d['instanceId']:
        saved = {'clientRequestId': str(uuid.uuid4()), 'pickupSecret': secrets.token_hex(32), 'clientName': client, 'purpose': '按 Skill 连接随记 MCP，并在本机保存供该客户端后续复用', 'instanceId': d['instanceId']}
        save_private(pending, saved)
    request = {key: value for key, value in saved.items() if key != 'instanceId'}
    made = http_json(d['requestUrl'], {'op': 'request', **request})
    picked = http_json(d['requestUrl'], {'op': 'pickup', 'requestId': made['requestId'], 'pickupSecret': saved['pickupSecret']})
    status = picked.get('status')
    if status == 'approved':
        token = picked.get('token')
        if not isinstance(token, str) or not token:
            raise ConnectionError('批准结果没有有效凭据；请重新申请。')
        save_private(cache, {'version': 1, 'client': client, 'token': token})
        remove_owned(pending)
        initialized(d, token)
        return {'status': 'connected', 'mcpUrl': d['mcpUrl'], 'client': client}, token
    if status != 'pending':
        remove_owned(pending)
        return {'status': status, 'message': '申请未获批准或已失效；不会取得 Token。需要时重新运行以申请。'}, None
    return {'status': 'pending', 'requestId': made['requestId'], 'code': made['code'], 'expiresAt': made['expiresAt'], 'message': '请在 DSH 桌面打开随记，核对配对码并明确允许。批准后再次运行本命令。'}, None

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('operation', choices=['connect', 'call'])
    parser.add_argument('--client', required=True, help='真实客户端名称，例如 Codex；名称不是身份认证')
    args = parser.parse_args()
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        if hasattr(stream, 'reconfigure'):
            stream.reconfigure(encoding='utf-8')
    client = args.client.strip()
    if not client:
        raise ConnectionError('需要客户端名称。')
    d = discover()
    status, token = connect(d, client)
    if args.operation == 'call' and token:
        try:
            body = json.load(sys.stdin)
        except ValueError:
            raise ConnectionError('stdin 需要 MCP JSON 对象。') from None
        if not isinstance(body, dict) or set(body) - {'method', 'params'} or not isinstance(body.get('method'), str):
            raise ConnectionError('调用只接受 method 和 params。')
        result = rpc(d, token, body['method'], body.get('params'))
        print(json.dumps(result, ensure_ascii=False).replace(token, '[MCP Token 已隐藏]'))
        if isinstance(result, dict) and 'error' in result:
            return 1
    else:
        print(json.dumps(status, ensure_ascii=False))
        if not token:
            return 3
    return 0

if __name__ == '__main__':
    try:
        sys.exit(main())
    except ConnectionError as error:
        print(json.dumps({'status': 'error', 'message': str(error)}, ensure_ascii=False))
        sys.exit(1)
    except (OSError, KeyError, TypeError, AttributeError, ValueError):
        # Never display raw exceptions: they can contain input or credentials.
        print(json.dumps({'status': 'error', 'message': '连接未完成；请检查本机发现文件、权限和 DSH 授权状态。不要读取或粘贴 Token 来绕过授权。'}, ensure_ascii=False))
        sys.exit(1)
