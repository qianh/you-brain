// Keep upstream's entire Compose tree, fonts, locales and assets. Only the
// app boundary (startup, package updates, FCM and exported components) differs.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { checkout, here, revision } from './source.mjs'
const dir = resolve(here, 'vendor')
mkdirSync(dir, {recursive:true})
const marker = resolve(dir, '.source')
const key = revision + ':' + createHash('sha256').update(readFileSync(new URL(import.meta.url))).digest('hex')
if (!existsSync(marker) || readFileSync(marker,'utf8') !== key) {
  const repo = checkout()
  const files = ['android-native/app/src/main', 'android-native/app/proguard-rules.pro','android-native/app/compose_stability.conf','LICENSE']
  const archive = resolve(dir, 'android.tar')
  execFileSync('git',['archive','--format=tar','-o',archive,revision,...files],{cwd:repo})
  rmSync(resolve(dir,'android-native'),{recursive:true,force:true})
  execFileSync('tar',['-xf',archive],{cwd:dir})
  rmSync(archive)
  const main = resolve(dir,'android-native/app/src/main')
  function patch(name, ...changes) {
    const target = resolve(main,name)
    let t = readFileSync(target,'utf8')
    for (const [before, after] of changes) {
      const next = t.replace(before,after)
      if (next === t) throw Error('Alma source mismatch: '+name)
      t = next
    }
    writeFileSync(target,t)
  }
  patch('AndroidManifest.xml',
    [/ +<uses-permission android:name="android.permission.(REQUEST_INSTALL_PACKAGES|UPDATE_PACKAGES_WITHOUT_USER_ACTION)" \/>/g, ''],
    [/<application[\s\S]*?<activity\s+android:name=".app.AlmaActivity"/, '<application>\n        <activity android:name=".app.AlmaActivity"'],
    ['android:exported="true"', 'android:exported="false"'],
    [/<intent-filter>[\s\S]*?<receiver\s+android:name=".agents.AgentNotificationReceiver"/, '</activity>\n        <receiver android:name=".agents.AgentNotificationReceiver"'],
    [/<receiver\s+android:name=".support.UpdateReceiver"[\s\S]*?<service\s+android:name=".app.ReplyKeepAlive"/,'<service android:name=".app.ReplyKeepAlive"'],
    [/<(receiver|service)\s+android:name/g, '<$1 android:name'],
    ['androidx.core.content.FileProvider', '.app.AlmaFileProvider'])
  const pkg = 'java/me/yetone/alma/'
  patch(pkg+'app/AlmaApplication.kt',
    ['class AlmaApplication : Application()', 'class AlmaFileProvider : androidx.core.content.FileProvider()\n\nopen class AlmaApplication : Application()'],
    ['super.onCreate()', `super.onCreate()
    }
    private var initialized = false
    fun initializeAlma() {
        if (initialized) return
        initialized = true`],
    ['Platform.init(this)', 'Platform.init(this)\n        Embedded.prepare()'],
    ['AppIconManager.refresh(this)', '// U-Brain owns the launcher icon.'],
    ['app.resume(); me.yetone.alma.support.AppUpdate.resume()', 'app.resume()'])
  patch(pkg+'app/AlmaActivity.kt', ['DevFlags.load(intent)', `DevFlags.load(intent)
        (application as AlmaApplication).initializeAlma()
        Embedded.prepare()
        if (Embedded.devices.isNotEmpty()) AlmaApplication.app.refreshEmbedded()`])
  // The embedded activity sits above U-Brain. Only replace the root's
  // double-back handler; Alma still owns navigation inside chats and sheets.
  patch(pkg+'app/RootView.kt',
    ['fun RootView(app: AppModel) {', 'fun RootView(app: AppModel) {\n    UBrainRootBackHandler()'],
    ['PairingView(app)', 'UBrainHome { PairingView(app) }'])
  patch(pkg+'threads/ThreadsView.kt',
    [/    \/\/ At the phone's root a back[^]*?moveTaskToBack\(true\)[^]*?\n    }\n/, ''],
    ['if (personalHome && path.canPop) {',
      `if (!sidebar && !personalHome) me.yetone.alma.app.UBrainBackButton()
                        if (personalHome && path.canPop) {`],
    ['SplitHome(app, path,', 'SplitHome(herdrOnly, app, path,'],
    ['private fun SplitHome(\n', 'private fun SplitHome(\n    herdrOnly: Boolean,\n'],
    ['enabled = inAgents && path.ids.size == 1', 'enabled = !herdrOnly && inAgents && path.ids.size == 1'],
    ['Box(\n        Modifier.width(listWidth).fillMaxHeight()',
      'me.yetone.alma.app.UBrainHome(\n        Modifier.width(listWidth).fillMaxHeight()'])
  // Use the active tab's canvas colour. A tablet already has the sidebar button.
  patch(pkg+'personal/PersonalHomeView.kt',
    ['Box(Modifier.fillMaxSize().background(Theme.Personal.page)) {',
      'me.yetone.alma.app.UBrainHome(Modifier.fillMaxSize().background(Theme.Personal.page), showBack = !columnButton) {'])
  patch(pkg+'app/AppModel.kt',
    ['fun pair(link: PairingLink) {', `internal fun refreshEmbedded() {
        pairings = PairingStore.loadAll()
        PairingStore.activeId?.let { switchTo(it) }
    }

    fun pair(link: PairingLink) {`],
    [/else DirectBackend\((pairing|p)\.link.target\)/g,'else Embedded.backend($1.link.target)'])
  patch(pkg+'support/AppUpdate.kt', ['suspend fun check(manual: Boolean = false) {','suspend fun check(manual: Boolean = false) {\n        if (me.yetone.alma.BuildConfig.EMBEDDED) return'])
  writeFileSync(resolve(main,'assets/LICENSE.alma'), readFileSync(resolve(dir,'LICENSE')))
  writeFileSync(marker,key)
}
const aar = resolve(dir,'sherpa.aar')
const expected = '07e042d97f3a6bd5b7fe74d4eef0513dc01a714b16c15a903250095aba43a575'
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex')
if (!existsSync(aar) || digest(aar) !== expected) {
  const part = aar + '.part'
  execFileSync('curl',['--fail','--location','--silent','--show-error','--retry','2','--max-time','300',
    'https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.1/sherpa-onnx-static-link-onnxruntime-2.0.1.aar','-o',part])
  if (digest(part) !== expected) throw Error('sherpa-onnx checksum mismatch')
  renameSync(part,aar)
}
