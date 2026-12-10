#!/usr/bin/env python3
"""Install the login adapter for the pinned NapCat v4.18.42 bundle."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import stat
import subprocess
import tempfile
import urllib.request

source = Path(__file__).resolve().parent.parent
base = Path('/srv/deepseekfish/napcat/vendor/napcat')
node = '/srv/deepseekfish/app/runtime/tools/node/bin/node'


def replace_once(text, before, after):
    if text.count(before) != 1:
        raise SystemExit('Pinned NapCat v4.18.42 layout differs; no patch applied: ' + before.splitlines()[0])
    return text.replace(before, after, 1)


def patch_qr_callbacks(text):
    picture = 'c.onQRCodeGetPicture = ({ pngBase64QrcodeData: u, qrcodeUrl: d }) => {'
    text = replace_once(text, picture, picture + '\n    fishQRCode.pictureReceived();')
    return replace_once(text,
        '''    o.isLogined || (e.logError("[Core] [Login] Login Error,ErrType: ", u, " ErrCode:", d), u === 1 && d === 3 && (de.setQQLoginError("二维码已过期，请刷新"), t.getQRCodePicture()));
  }, c.onLoginFailed = (...u) => {
    const d = JSON.stringify(u);
    e.logError("[Core] [Login] Login Error , ErrInfo: ", d), de.setQQLoginError(`登录失败: ${d}`);
  }, t.addKernelLoginListener(Xu(c, e)), t.connect(), await a;''',
        '''    if (!o.isLogined) {
      e.logError("[Core] [Login] Login Error,ErrType: ", u, " ErrCode:", d);
      fishQRCode.loginFailed("", u === 1 && d === 3);
    }
  }, c.onLoginFailed = (...u) => {
    const d = JSON.stringify(u);
    e.logError("[Core] [Login] Login Error , ErrInfo: ", d);
    if (!o.isLogined) fishQRCode.loginFailed(`登录失败: ${d}`);
  }, fishQRCode.attach(de, () => t.getQRCodePicture(), () => o.isLogined || de.getQQLoginStatus()),
     t.addKernelLoginListener(Xu(c, e)), t.connect(), await a;''')


def patch_backend(text):
    replacements = (
        ('Ve.NapCatHelper.onPasswordLoginRequested = t;', 'Ve.NapCatHelper.onPasswordLoginRequested = fishLogin.wrap(t);'),
        ('Ve.NapCatHelper.onCaptchaLoginRequested = t;', 'Ve.NapCatHelper.onCaptchaLoginRequested = fishLogin.wrap(t);'),
        ('Ve.NapCatHelper.onNewDeviceLoginRequested = t;', 'Ve.NapCatHelper.onNewDeviceLoginRequested = fishLogin.wrap(t);'),
        ('Ve.WebUiConfigQuickFunction = t;', 'Ve.WebUiConfigQuickFunction = fishLogin.guard(t); fishLogin.attach(de, uin => Ct.UpdateAutoLoginAccount(uin));'),
        ('yt.post("/PasswordLogin", Ghe);', '''yt.post("/FishLoginStatus", (t,e) => { try { return he(e, fishLogin.status()); } catch { return te(e,"LOGIN_STATE_UNAVAILABLE"); } });
yt.post("/FishRememberLogin", async (t,e) => { if (!de.getQQLoginStatus() || String(t.body?.uin) !== de.getQQLoginUin()) return te(e,"CURRENT_ACCOUNT_REQUIRED"); try { await fishLogin.save(String(t.body.uin),t.body.passwordMd5,false); return he(e,{saved:true}); } catch { return te(e,"LOGIN_SAVE_FAILED"); } });
yt.post("/FishForgetLogin", (t,e) => { try { fishLogin.forget(); return he(e,{saved:false}); } catch { return te(e,"LOGIN_DELETE_FAILED"); } });
yt.post("/PasswordLogin", (t,e,n) => { fishLogin.choose(t.body?.uin,t.body?.rememberLogin); return Ghe(t,e,n); });'''),
        ('yt.post("/CheckLoginStatus", Mhe);', '''yt.post("/CheckLoginStatus", (t,e) => { fishQRCode.refreshIfStale(); return Mhe(t,e); });'''),
        ('yt.post("/GetQQLoginQrcode", Fhe);', '''yt.post("/GetQQLoginQrcode", (t,e) => {
  if (fishQRCode.refreshIfStale() && !de.getQQLoginQrcodeURL()) return he(e, { qrcode: "" });
  return Fhe(t,e);
});'''),
    )
    for before, after in replacements:
        text = replace_once(text, before, after)
    return 'import {fishLogin, fishQRCode} from "./deepseekfish-login.mjs";\n' + patch_qr_callbacks(text)


def patch_login_page(text):
    replacements = (
        ('[w,C]=r.useState(""),Q=()=>', '[w,C]=r.useState(""),[fishRemember,fishSetRemember]=r.useState(!1),Q=()=>'),
        ('n(f,w)};return', 'n(f,w,fishRemember)};return'),
        ('ae=async(o,s)=>', 'ae=async(o,s,fishRemember)=>'),
        ('k.passwordLogin(o,j)', 'k.passwordLogin(o,j,fishRemember)'),
        ('size:"lg",autoComplete:"new-password"})]}),e.jsx("div",{className:"flex justify-center mt-5"',
         'size:"lg",autoComplete:"new-password"}),e.jsxs("label",{className:"flex items-center gap-2 text-sm text-default-600 cursor-pointer",children:[e.jsx("input",{type:"checkbox",name:"rememberLogin",checked:fishRemember,onChange:j=>fishSetRemember(j.target.checked),disabled:l,style:{width:16,height:16,accentColor:"hsl(var(--heroui-primary))"}}),"未来自动登录"]})]}),e.jsx("div",{className:"flex justify-center mt-5"'),
        ('!g&&(!b||A==="qrcode")&&c.alert(', '!g&&s.loginError!=="二维码已过期，正在自动刷新"&&(!b||A==="qrcode")&&c.alert('),
    )
    for before, after in replacements:
        text = replace_once(text, before, after)
    return text


def install_file(target, content, mode=0o644):
    if content is None:
        target.unlink(missing_ok=True)
        return
    fd, temp = tempfile.mkstemp(prefix='.deepseekfish-login-', dir=target.parent)
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(content)
            os.fchmod(stream.fileno(), mode)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp, target)
    finally:
        Path(temp).unlink(missing_ok=True)


def reload_worker():
    token = json.loads(Path('/srv/deepseekfish/napcat/state/config/webui.json').read_text())['token']

    def call(route, body, credential=None):
        headers = {'Content-Type': 'application/json'}
        if credential:
            headers['Authorization'] = 'Bearer ' + credential
        req = urllib.request.Request('http://127.0.0.1:6099/api' + route, data=json.dumps(body).encode(), headers=headers)
        with urllib.request.urlopen(req, timeout=20) as response:
            return json.load(response)

    auth = call('/auth/login', {'hash': hashlib.sha256((token + '.napcat').encode()).hexdigest()})
    credential = auth.get('data', {}).get('Credential')
    if not credential:
        raise SystemExit('Native WebUI authentication failed; installed files preserved.')
    if call('/QQLogin/RestartNapCat', {}, credential).get('code') != 0:
        raise SystemExit('Native worker reload was not accepted.')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_mutually_exclusive_group()
    actions.add_argument('--restart', action='store_true')
    actions.add_argument('--reload-worker', action='store_true')
    actions.add_argument('--check', action='store_true', help='Check the installed originals and syntax without writing to the deployment.')
    args = parser.parse_args()
    if not args.check and os.geteuid() != 0:
        raise SystemExit('Run with sudo to update the isolated NapCat deployment.')

    originals = {}

    def native_source(file):
        original = file.with_name(file.name + '.deepseekfish-original')
        if original.is_file():
            return original.read_text()
        contents = file.read_bytes()
        originals[original] = contents
        return contents.decode()

    def find_asset(pattern, marker):
        matches = [file for file in sorted((base / 'static/assets').glob(pattern)) if marker in file.read_text()]
        if len(matches) != 1:
            raise SystemExit('Pinned NapCat v4.18.42 assets differ; no patch applied: ' + pattern)
        return matches[0]

    target = base / 'napcat.mjs'
    html = base / 'static/index.html'
    manager = find_asset('qq_manager-*.js', 'static async passwordLogin')
    login = find_asset('qq_login-*.js', 'Me=({onSubmit:')
    manager_text = replace_once(native_source(manager),
        'static async passwordLogin(a,i){return(await t.post("/QQLogin/PasswordLogin",{uin:a,passwordMd5:i}))',
        'static async passwordLogin(a,i,s=!1){return(await t.post("/QQLogin/PasswordLogin",{uin:a,passwordMd5:i,rememberLogin:s===!0}))')
    html_text = native_source(html)
    if '</body>' not in html_text:
        raise SystemExit('Native WebUI HTML differs; no patch applied.')
    changes = {
        base / 'deepseekfish-login.mjs': (source / 'deploy/napcat-login-memory.mjs').read_bytes(),
        manager: manager_text.encode(),
        login: patch_login_page(native_source(login)).encode(),
        target: patch_backend(native_source(target)).encode(),
        html: html_text.encode(),
        base / 'static/assets/deepseekfish-login.js': None,
    }
    with tempfile.TemporaryDirectory(prefix='fish-napcat-login-check-') as scratch:
        for file, contents in changes.items():
            if contents is not None and file.suffix in ('.mjs', '.js'):
                prepared = Path(scratch) / file.name
                prepared.write_bytes(contents)
                subprocess.run([node, '--check', str(prepared)], check=True)
    if args.check:
        print('NapCat v4.18.42 originals and generated JavaScript syntax checked.')
        return

    for file, contents in originals.items():
        install_file(file, contents)
    applied = []
    try:
        for file, contents in changes.items():
            previous = file.read_bytes() if file.exists() else None
            mode = stat.S_IMODE(file.stat().st_mode) if previous is not None else 0o644
            if previous != contents:
                applied.append((file, previous, mode))
                install_file(file, contents)
        if args.restart:
            subprocess.run(['systemctl', 'restart', 'deepseekfish-napcat.service'], check=True)
    except (OSError, subprocess.CalledProcessError):
        for file, previous, mode in reversed(applied):
            install_file(file, previous, mode)
        if args.restart:
            subprocess.run(['systemctl', 'restart', 'deepseekfish-napcat.service'], check=False)
        raise
    if args.reload_worker:
        reload_worker()
    disposition = 'Installed' if applied else 'Already installed'
    print(disposition + ': native password persistence, QR refresh, and future-auto-login checkbox.')


if __name__ == '__main__':
    main()
