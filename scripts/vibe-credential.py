#!/usr/bin/env python3
"""Mistral Vibe credential locator. Run with Vibe's own interpreter (keyring).

Mode "label" prints the account label and exits 1 when signed out; it never
prints a secret. Mode "secret" prints JSON for the quota worker only.
Order matches Vibe: process env, the OS keyring, then $VIBE_HOME/.env.
"""
import base64, json, os, re, sys, urllib.request

ENV_KEY = 'MISTRAL_API_KEY'
PLANS = {'EDU': 'Student', 'PRO': 'Pro', 'TEAM': 'Team', 'ENTERPRISE': 'Enterprise', 'FREE': 'Free', 'SCALE': 'Scale'}


def env_file_key(home):
    try:
        with open(os.path.join(home, '.env'), errors='replace') as f:
            for line in f:
                m = re.match(r'\s*(?:export\s+)?MISTRAL_API_KEY\s*=\s*["\']?([^"\'\s#]+)', line)
                if m: return m.group(1)
    except OSError: pass
    return ''


def claims(token):
    try:
        p = token.split('.')[1]
        d = json.loads(base64.urlsafe_b64decode(p + '=' * (-len(p) % 4)))
        return d if isinstance(d, dict) else {}
    except (ValueError, IndexError, AttributeError): return {}


def locate():
    home = os.environ.get('VIBE_HOME') or os.path.expanduser('~/.vibe')
    key = os.environ.get(ENV_KEY) or ''
    oidc = None
    if not key:
        try:
            import keyring
            for service in ('ai.mistral.vibe', 'vibe'):
                key = keyring.get_password(service, ENV_KEY) or ''
                if key: break
            if not key:
                raw = keyring.get_password('ai.mistral.vibe.oidc', 'cli-oidc:v1:tokens')
                oidc = json.loads(raw) if raw else None
        except Exception: pass
    if not key and not oidc: key = env_file_key(home)
    return key, oidc if isinstance(oidc, dict) else None


def logout():
    home = os.environ.get('VIBE_HOME') or os.path.expanduser('~/.vibe')
    try:
        import keyring
        for service, user in (('ai.mistral.vibe', ENV_KEY), ('vibe', ENV_KEY), ('ai.mistral.vibe.oidc', 'cli-oidc:v1:tokens')):
            try: keyring.delete_password(service, user)
            except Exception: pass
    except Exception: pass
    path = os.path.join(home, '.env')
    try:
        with open(path) as f: lines = f.readlines()
    except OSError: lines = None
    if lines is not None:
        kept = [l for l in lines if not re.match(r'\s*(?:export\s+)?MISTRAL_API_KEY\s*=', l)]
        if kept != lines:
            tmp = path + '.axon-tmp'
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, 'w') as f: f.writelines(kept)
            os.replace(tmp, path)
    print('Sesión de Mistral Vibe cerrada')


def main():
    mode = sys.argv[1] if len(sys.argv) > 1 else 'label'
    if mode == 'logout': logout(); return
    key, oidc = locate()
    if mode == 'secret':
        out = {'kind': 'api_key', 'access': key} if key else {'kind': 'oidc', 'access': oidc.get('access_token') or '',
               'idToken': oidc.get('id_token') or '', 'expiresAt': oidc.get('expires_at'), 'tenant': oidc.get('tenant')} if oidc else {}
        print(json.dumps(out)); return
    if oidc:
        c = claims(oidc.get('id_token') or '')
        print(c.get('email') or 'Mistral AI · sesión del navegador'); return
    if not key: sys.exit(1)
    # The subscription names the real plan (EDU, Pro…). /whoami reports the
    # API tier of the key (often FREE even on a paid Vibe plan).
    plan = None
    for url, field in (('https://api.mistral.ai/v1/billing/subscription', 'plan_name'), ('https://console.mistral.ai/api/vibe/whoami', 'plan_name')):
        try:
            req = urllib.request.Request(url, headers={'Authorization': 'Bearer ' + key, 'Accept': 'application/json', 'User-Agent': 'axon/1'})
            with urllib.request.urlopen(req, timeout=5) as r: plan = json.load(r).get(field)
            if plan: break
        except Exception: continue
    print('Mistral · ' + PLANS.get(str(plan).upper(), str(plan).title())[:60] if plan else 'Mistral AI · API key')


if __name__ == '__main__': main()
