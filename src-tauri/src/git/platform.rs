use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

const MAX_MANIFEST_BYTES: usize = 64 * 1024;
const MAX_PACKAGE_JSON_BYTES: usize = 256 * 1024;
const MAX_PBXPROJ_SCAN_BYTES: usize = 2 * 1024 * 1024;
const MAX_MONOREPO_PROBE_SUBDIRS: usize = 12;

const SKIP_DIRS: &[&str] = &[
    "node_modules",
    "target",
    "build",
    "dist",
    ".git",
    "Pods",
    "DerivedData",
    "oh_modules",
    ".gradle",
    "vendor",
    ".venv",
    "venv",
    "__pycache__",
    ".next",
    ".nuxt",
    ".output",
    ".idea",
    ".vscode",
];

const WORKSPACE_CONTAINER_DIRS: &[&str] = &["apps", "packages", "services", "clients"];

const MULTI_END_ROLE_DIRS: &[&str] = &[
    "apps", "packages", "services", "clients", "frontend", "web", "client", "backend", "server",
    "api", "mobile", "ios", "android", "harmony", "ohos", "desktop", "sdk", "docs",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RepoPlatformKind {
    Ios,
    Macos,
    Android,
    Harmony,
    Desktop,
    Web,
    CrossPlatform,
    Miniprogram,
    Backend,
    Sdk,
    Cli,
    Docs,
    Monorepo,
    Generic,
}

impl RepoPlatformKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ios => "ios",
            Self::Macos => "macos",
            Self::Android => "android",
            Self::Harmony => "harmony",
            Self::Desktop => "desktop",
            Self::Web => "web",
            Self::CrossPlatform => "cross-platform",
            Self::Miniprogram => "miniprogram",
            Self::Backend => "backend",
            Self::Sdk => "sdk",
            Self::Cli => "cli",
            Self::Docs => "docs",
            Self::Monorepo => "monorepo",
            Self::Generic => "generic",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "ios" => Some(Self::Ios),
            "macos" => Some(Self::Macos),
            "android" => Some(Self::Android),
            "harmony" => Some(Self::Harmony),
            "desktop" => Some(Self::Desktop),
            "web" => Some(Self::Web),
            "cross-platform" => Some(Self::CrossPlatform),
            "miniprogram" => Some(Self::Miniprogram),
            "backend" => Some(Self::Backend),
            "sdk" => Some(Self::Sdk),
            "cli" => Some(Self::Cli),
            "docs" => Some(Self::Docs),
            "monorepo" => Some(Self::Monorepo),
            "generic" => Some(Self::Generic),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoPlatformInfo {
    pub primary: RepoPlatformKind,
    #[serde(default)]
    pub sub_platforms: Vec<RepoPlatformKind>,
    #[serde(default)]
    pub framework: Option<String>,
}

impl RepoPlatformInfo {
    fn single(primary: RepoPlatformKind, framework: Option<&str>) -> Self {
        Self {
            primary,
            sub_platforms: Vec::new(),
            framework: framework.map(str::to_string),
        }
    }

    fn with_subs(
        primary: RepoPlatformKind,
        framework: Option<&str>,
        sub_platforms: Vec<RepoPlatformKind>,
    ) -> Self {
        Self {
            primary,
            sub_platforms,
            framework: framework.map(str::to_string),
        }
    }

    fn generic() -> Self {
        Self::single(RepoPlatformKind::Generic, None)
    }
}

struct DirSnapshot {
    files: HashSet<String>,
    dirs: Vec<String>,
    xcodeproj_dirs: Vec<PathBuf>,
    csproj_files: Vec<PathBuf>,
    has_xcworkspace: bool,
    has_podspec: bool,
    has_sln: bool,
    md_count: usize,
    script_count: usize,
}

impl DirSnapshot {
    fn read(dir: &Path) -> Option<Self> {
        let entries = fs::read_dir(dir).ok()?;
        let mut files = HashSet::new();
        let mut dirs = Vec::new();
        let mut xcodeproj_dirs = Vec::new();
        let mut csproj_files = Vec::new();
        let mut has_xcworkspace = false;
        let mut has_podspec = false;
        let mut has_sln = false;
        let mut md_count = 0usize;
        let mut script_count = 0usize;

        for entry in entries.flatten() {
            let path = entry.path();
            let Some(name) = entry.file_name().to_str().map(str::to_string) else {
                continue;
            };
            let Ok(ft) = entry.file_type() else {
                continue;
            };

            if ft.is_dir() {
                if name.ends_with(".xcodeproj") {
                    xcodeproj_dirs.push(path);
                    continue;
                }
                if name.ends_with(".xcworkspace") {
                    has_xcworkspace = true;
                    continue;
                }
                if SKIP_DIRS.contains(&name.as_str()) {
                    continue;
                }
                dirs.push(name);
            } else if ft.is_file() || ft.is_symlink() {
                let lower = name.to_ascii_lowercase();
                if lower.ends_with(".podspec") {
                    has_podspec = true;
                } else if lower.ends_with(".csproj") {
                    csproj_files.push(path);
                } else if lower.ends_with(".sln") {
                    has_sln = true;
                } else if lower.ends_with(".md") || lower.ends_with(".mdx") {
                    md_count += 1;
                } else if lower.ends_with(".sh")
                    || lower.ends_with(".zsh")
                    || lower.ends_with(".bash")
                    || lower.ends_with(".ps1")
                {
                    script_count += 1;
                }
                files.insert(name);
            }
        }

        dirs.sort();
        xcodeproj_dirs.sort();
        csproj_files.sort();

        Some(Self {
            files,
            dirs,
            xcodeproj_dirs,
            csproj_files,
            has_xcworkspace,
            has_podspec,
            has_sln,
            md_count,
            script_count,
        })
    }

    fn has_file(&self, name: &str) -> bool {
        self.files.contains(name)
    }

    fn has_dir(&self, name: &str) -> bool {
        self.dirs.iter().any(|d| d == name)
    }
}

fn read_head_string(path: &Path, max_bytes: usize) -> Option<String> {
    let file = File::open(path).ok()?;
    let mut buf = Vec::with_capacity(max_bytes.min(8192));
    file.take(max_bytes as u64).read_to_end(&mut buf).ok()?;
    Some(String::from_utf8_lossy(&buf).into_owned())
}

fn inspect_pbxproj_platforms(pbxproj_path: &Path) -> (bool, bool) {
    let Ok(file) = File::open(pbxproj_path) else {
        return (false, false);
    };
    let mut reader = BufReader::new(file);
    let mut line = String::new();
    let mut bytes_read = 0usize;
    let mut has_ios = false;
    let mut has_macos = false;

    loop {
        line.clear();
        let Ok(n) = reader.read_line(&mut line) else {
            break;
        };
        if n == 0 {
            break;
        }
        bytes_read = bytes_read.saturating_add(n);
        let trimmed = line.trim();
        if trimmed.contains("SDKROOT = iphoneos")
            || trimmed.contains("SDKROOT = \"iphoneos\"")
            || trimmed.contains("IPHONEOS_DEPLOYMENT_TARGET")
            || (trimmed.contains("SUPPORTED_PLATFORMS") && trimmed.contains("iphone"))
        {
            has_ios = true;
        }
        if trimmed.contains("SDKROOT = macosx")
            || trimmed.contains("SDKROOT = \"macosx\"")
            || (trimmed.contains("SUPPORTED_PLATFORMS") && trimmed.contains("macosx"))
        {
            has_macos = true;
        }
        if (has_ios && has_macos) || bytes_read >= MAX_PBXPROJ_SCAN_BYTES {
            break;
        }
    }

    (has_ios, has_macos)
}

fn parse_package_json(dir: &Path) -> Option<Value> {
    let text = read_head_string(&dir.join("package.json"), MAX_PACKAGE_JSON_BYTES)?;
    serde_json::from_str::<Value>(&text).ok()
}

fn collect_package_deps(pkg: &Value) -> HashSet<String> {
    let mut deps = HashSet::new();
    for section in ["dependencies", "devDependencies", "peerDependencies"] {
        if let Some(obj) = pkg.get(section).and_then(Value::as_object) {
            for key in obj.keys() {
                deps.insert(key.to_ascii_lowercase());
            }
        }
    }
    deps
}

fn has_non_empty_bin(pkg: &Value) -> bool {
    match pkg.get("bin") {
        Some(Value::String(s)) => !s.trim().is_empty(),
        Some(Value::Object(map)) => !map.is_empty(),
        _ => false,
    }
}

fn has_package_workspaces(pkg: &Value) -> bool {
    match pkg.get("workspaces") {
        Some(Value::Array(arr)) => !arr.is_empty(),
        Some(Value::Object(obj)) => obj
            .get("packages")
            .and_then(Value::as_array)
            .is_some_and(|arr| !arr.is_empty()),
        _ => false,
    }
}

fn contains_token(haystack: &str, token: &str) -> bool {
    let mut start = 0usize;
    while let Some(offset) = haystack[start..].find(token) {
        let idx = start + offset;
        let end = idx + token.len();
        let prev_ok = idx == 0
            || !haystack[..idx]
                .chars()
                .next_back()
                .is_some_and(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
        let next_ok = end >= haystack.len()
            || !haystack[end..]
                .chars()
                .next()
                .is_some_and(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
        if prev_ok && next_ok {
            return true;
        }
        start = end;
    }
    false
}

fn push_unique(list: &mut Vec<RepoPlatformKind>, kind: RepoPlatformKind) {
    if !list.contains(&kind) {
        list.push(kind);
    }
}

fn detect_desktop_shell(dir: &Path, snap: &DirSnapshot, pkg: Option<&Value>) -> Option<RepoPlatformInfo> {
    if dir.join("src-tauri/tauri.conf.json").is_file() || snap.has_file("tauri.conf.json") {
        return Some(RepoPlatformInfo::single(
            RepoPlatformKind::Desktop,
            Some("Tauri"),
        ));
    }
    if snap.has_file("wails.json") {
        return Some(RepoPlatformInfo::single(
            RepoPlatformKind::Desktop,
            Some("Wails"),
        ));
    }
    if let Some(pkg_val) = pkg {
        let deps = collect_package_deps(pkg_val);
        if deps.contains("electron")
            || deps.contains("electron-builder")
            || deps.contains("@electron-forge/cli")
        {
            return Some(RepoPlatformInfo::single(
                RepoPlatformKind::Desktop,
                Some("Electron"),
            ));
        }
    }
    None
}

fn detect_flutter_or_dart(dir: &Path) -> Option<RepoPlatformInfo> {
    let pubspec = read_head_string(&dir.join("pubspec.yaml"), MAX_MANIFEST_BYTES)?;
    let lower = pubspec.to_ascii_lowercase();
    let is_flutter = lower.contains("sdk: flutter") || lower.lines().any(|l| l.trim_start().starts_with("flutter:"));
    if !is_flutter {
        let kind = if dir.join("bin").is_dir() {
            RepoPlatformKind::Cli
        } else {
            RepoPlatformKind::Sdk
        };
        return Some(RepoPlatformInfo::single(kind, Some("Dart")));
    }

    let has_desktop_non_mac = dir.join("windows").is_dir() || dir.join("linux").is_dir();
    let mut subs = Vec::new();
    if dir.join("ios").is_dir() {
        push_unique(&mut subs, RepoPlatformKind::Ios);
    }
    if dir.join("android").is_dir() {
        push_unique(&mut subs, RepoPlatformKind::Android);
    }
    if dir.join("ohos").is_dir() {
        push_unique(&mut subs, RepoPlatformKind::Harmony);
    }
    if has_desktop_non_mac {
        push_unique(&mut subs, RepoPlatformKind::Desktop);
    } else if dir.join("macos").is_dir() {
        push_unique(&mut subs, RepoPlatformKind::Macos);
    }
    if dir.join("web").is_dir() {
        push_unique(&mut subs, RepoPlatformKind::Web);
    }

    if subs.len() >= 2 {
        Some(RepoPlatformInfo::with_subs(
            RepoPlatformKind::CrossPlatform,
            Some("Flutter"),
            subs,
        ))
    } else if subs.len() == 1 {
        Some(RepoPlatformInfo::single(subs[0], Some("Flutter")))
    } else {
        Some(RepoPlatformInfo::single(
            RepoPlatformKind::Sdk,
            Some("Flutter Package"),
        ))
    }
}

fn detect_harmony(dir: &Path, snap: &DirSnapshot) -> Option<RepoPlatformInfo> {
    let has_app_scope = dir.join("AppScope/app.json5").is_file();
    let is_harmony = has_app_scope
        || snap.has_file("hvigorfile.ts")
        || snap.has_file("build-profile.json5")
        || snap.has_file("oh-package.json5");
    if !is_harmony {
        return None;
    }

    let module_is_lib = ["entry/src/main/module.json5", "src/main/module.json5"]
        .iter()
        .filter_map(|rel| read_head_string(&dir.join(rel), MAX_MANIFEST_BYTES))
        .any(|txt| txt.contains("\"har\"") || txt.contains("\"shared\""));

    if (!has_app_scope && snap.has_file("oh-package.json5")) || module_is_lib {
        Some(RepoPlatformInfo::single(
            RepoPlatformKind::Sdk,
            Some("HarmonyOS HAR"),
        ))
    } else {
        Some(RepoPlatformInfo::single(
            RepoPlatformKind::Harmony,
            Some("ArkTS · DevEco"),
        ))
    }
}

fn detect_miniprogram(dir: &Path, snap: &DirSnapshot) -> Option<RepoPlatformInfo> {
    if snap.has_file("project.config.json")
        && (snap.has_file("app.json")
            || dir.join("miniprogram/app.json").is_file()
            || dir.join("src/app.json").is_file())
    {
        return Some(RepoPlatformInfo::single(
            RepoPlatformKind::Miniprogram,
            Some("WeChat MiniProgram"),
        ));
    }
    if snap.has_file("mini.project.json") {
        return Some(RepoPlatformInfo::single(
            RepoPlatformKind::Miniprogram,
            Some("Alipay MiniProgram"),
        ));
    }
    None
}

fn detect_apple_or_swift(dir: &Path, snap: &DirSnapshot) -> Option<RepoPlatformInfo> {
    let has_xcode =
        !snap.xcodeproj_dirs.is_empty() || snap.has_xcworkspace || snap.has_file("Podfile") || snap.has_file("project.yml");
    if has_xcode {
        let (has_ios, has_macos) = snap
            .xcodeproj_dirs
            .first()
            .map(|proj| inspect_pbxproj_platforms(&proj.join("project.pbxproj")))
            .unwrap_or((false, false));

        if has_ios && has_macos {
            return Some(RepoPlatformInfo::with_subs(
                RepoPlatformKind::CrossPlatform,
                Some("Apple Multiplatform"),
                vec![RepoPlatformKind::Ios, RepoPlatformKind::Macos],
            ));
        }
        if has_macos && !has_ios {
            return Some(RepoPlatformInfo::single(
                RepoPlatformKind::Macos,
                Some("Xcode · macOS"),
            ));
        }
        return Some(RepoPlatformInfo::single(
            RepoPlatformKind::Ios,
            Some("Xcode · iOS"),
        ));
    }

    if snap.has_file("Package.swift") {
        let pkg_swift = read_head_string(&dir.join("Package.swift"), MAX_MANIFEST_BYTES)
            .unwrap_or_default();
        let lower = pkg_swift.to_ascii_lowercase();
        if contains_token(&lower, "vapor") || contains_token(&lower, "hummingbird") {
            return Some(RepoPlatformInfo::single(
                RepoPlatformKind::Backend,
                Some("Swift"),
            ));
        }
        if pkg_swift.contains(".library(") {
            return Some(RepoPlatformInfo::single(
                RepoPlatformKind::Sdk,
                Some("Swift Package"),
            ));
        }
        if pkg_swift.contains(".executable(") || pkg_swift.contains(".executableTarget(") {
            return Some(RepoPlatformInfo::single(
                RepoPlatformKind::Cli,
                Some("Swift CLI"),
            ));
        }
        return Some(RepoPlatformInfo::single(
            RepoPlatformKind::Sdk,
            Some("Swift Package"),
        ));
    }

    if snap.has_podspec {
        return Some(RepoPlatformInfo::single(
            RepoPlatformKind::Sdk,
            Some("CocoaPods"),
        ));
    }

    None
}

fn detect_gradle_or_maven(dir: &Path, snap: &DirSnapshot) -> Option<RepoPlatformInfo> {
    let has_gradle = snap.has_file("gradlew")
        || snap.has_file("gradlew.bat")
        || snap.has_file("settings.gradle.kts")
        || snap.has_file("settings.gradle")
        || snap.has_file("build.gradle.kts")
        || snap.has_file("build.gradle");

    if has_gradle {
        let mut combined = String::new();
        for rel in [
            "build.gradle.kts",
            "build.gradle",
            "settings.gradle.kts",
            "settings.gradle",
            "app/build.gradle.kts",
            "app/build.gradle",
            "gradle/libs.versions.toml",
            "shared/build.gradle.kts",
            "composeApp/build.gradle.kts",
        ] {
            if let Some(txt) = read_head_string(&dir.join(rel), MAX_MANIFEST_BYTES) {
                combined.push('\n');
                combined.push_str(&txt);
            }
        }
        let lower = combined.to_ascii_lowercase();

        if combined.contains("kotlin(\"multiplatform\")")
            || lower.contains("org.jetbrains.kotlin.multiplatform")
            || lower.contains("kotlinmultiplatform")
        {
            let mut subs = Vec::new();
            if lower.contains("androidtarget") || lower.contains("com.android") || dir.join("androidApp").is_dir() {
                push_unique(&mut subs, RepoPlatformKind::Android);
            }
            if lower.contains("iosarm64")
                || lower.contains("iossimulatorarm64")
                || lower.contains("iosx64")
                || dir.join("iosApp").is_dir()
            {
                push_unique(&mut subs, RepoPlatformKind::Ios);
            }
            if lower.contains("jvm(") && (lower.contains("compose.desktop") || dir.join("desktopApp").is_dir()) {
                push_unique(&mut subs, RepoPlatformKind::Desktop);
            }
            if lower.contains("wasmjs") || lower.contains("js(") {
                push_unique(&mut subs, RepoPlatformKind::Web);
            }
            return Some(RepoPlatformInfo::with_subs(
                RepoPlatformKind::CrossPlatform,
                Some("Kotlin Multiplatform"),
                subs,
            ));
        }

        if lower.contains("com.android.application")
            || lower.contains("android-application")
            || dir.join("app/src/main/AndroidManifest.xml").is_file()
        {
            return Some(RepoPlatformInfo::single(
                RepoPlatformKind::Android,
                Some("Android · Gradle"),
            ));
        }

        if lower.contains("com.android.library") || lower.contains("android-library") {
            return Some(RepoPlatformInfo::single(
                RepoPlatformKind::Sdk,
                Some("Android Library"),
            ));
        }

        if lower.contains("springframework.boot") || lower.contains("spring-boot") {
            return Some(RepoPlatformInfo::single(
                RepoPlatformKind::Backend,
                Some("Spring Boot"),
            ));
        }
        if lower.contains("io.ktor") {
            return Some(RepoPlatformInfo::single(
                RepoPlatformKind::Backend,
                Some("Ktor"),
            ));
        }
        if lower.contains("quarkus") || lower.contains("micronaut") {
            return Some(RepoPlatformInfo::single(
                RepoPlatformKind::Backend,
                Some("JVM Backend"),
            ));
        }

        if dir.join("src/main/AndroidManifest.xml").is_file() {
            return Some(RepoPlatformInfo::single(
                RepoPlatformKind::Android,
                Some("Android · Gradle"),
            ));
        }

        return Some(RepoPlatformInfo::single(
            RepoPlatformKind::Backend,
            Some("Gradle · JVM"),
        ));
    }

    if snap.has_file("pom.xml") {
        let pom = read_head_string(&dir.join("pom.xml"), MAX_MANIFEST_BYTES).unwrap_or_default();
        let fw = if pom.to_ascii_lowercase().contains("spring-boot") {
            "Spring Boot"
        } else {
            "Java · Maven"
        };
        return Some(RepoPlatformInfo::single(RepoPlatformKind::Backend, Some(fw)));
    }

    None
}

fn detect_nodejs(dir: &Path, snap: &DirSnapshot, pkg: &Value) -> RepoPlatformInfo {
    let deps = collect_package_deps(pkg);

    // Cross-platform mobile / multi-target JS frameworks
    if deps.contains("expo") {
        return RepoPlatformInfo::with_subs(
            RepoPlatformKind::CrossPlatform,
            Some("Expo"),
            vec![RepoPlatformKind::Ios, RepoPlatformKind::Android],
        );
    }
    if deps.contains("react-native") {
        return RepoPlatformInfo::with_subs(
            RepoPlatformKind::CrossPlatform,
            Some("React Native"),
            vec![RepoPlatformKind::Ios, RepoPlatformKind::Android],
        );
    }
    if deps.contains("@tarojs/taro") {
        return RepoPlatformInfo::with_subs(
            RepoPlatformKind::CrossPlatform,
            Some("Taro"),
            vec![RepoPlatformKind::Miniprogram, RepoPlatformKind::Web],
        );
    }
    if deps.contains("@dcloudio/uni-app") {
        return RepoPlatformInfo::with_subs(
            RepoPlatformKind::CrossPlatform,
            Some("UniApp"),
            vec![
                RepoPlatformKind::Miniprogram,
                RepoPlatformKind::Ios,
                RepoPlatformKind::Android,
            ],
        );
    }
    if deps.contains("@capacitor/core") || deps.contains("@ionic/core") || deps.contains("@ionic/react") || deps.contains("@ionic/vue") {
        return RepoPlatformInfo::with_subs(
            RepoPlatformKind::CrossPlatform,
            Some("Capacitor"),
            vec![
                RepoPlatformKind::Ios,
                RepoPlatformKind::Android,
                RepoPlatformKind::Web,
            ],
        );
    }

    // Docs frameworks take priority over generic Web
    for (dep, label) in [
        ("vitepress", "VitePress"),
        ("@docusaurus/core", "Docusaurus"),
        ("docusaurus", "Docusaurus"),
        ("nextra", "Nextra"),
        ("mintlify", "Mintlify"),
        ("docsify", "Docsify"),
        ("docsify-cli", "Docsify"),
        ("@astrojs/starlight", "Starlight"),
        ("rspress", "Rspress"),
        ("vuepress", "VuePress"),
        ("fumadocs-core", "Fumadocs"),
    ] {
        if deps.contains(dep) {
            return RepoPlatformInfo::single(RepoPlatformKind::Docs, Some(label));
        }
    }

    // IDE & browser extensions
    if pkg
        .get("engines")
        .and_then(|e| e.get("vscode"))
        .is_some()
    {
        return RepoPlatformInfo::single(RepoPlatformKind::Sdk, Some("VS Code Extension"));
    }
    for manifest_rel in ["manifest.json", "public/manifest.json"] {
        if let Some(txt) = read_head_string(&dir.join(manifest_rel), 16 * 1024) {
            if txt.contains("\"manifest_version\"") {
                return RepoPlatformInfo::single(RepoPlatformKind::Sdk, Some("Browser Extension"));
            }
        }
    }

    // Web frontend frameworks
    for (dep, label) in [
        ("next", "Next.js"),
        ("nuxt", "Nuxt"),
        ("astro", "Astro"),
        ("@sveltejs/kit", "SvelteKit"),
        ("svelte", "Svelte"),
        ("@angular/core", "Angular"),
        ("solid-js", "Solid"),
        ("@remix-run/react", "Remix"),
        ("vue", "Vue"),
        ("react", "React"),
        ("react-dom", "React"),
    ] {
        if deps.contains(dep) {
            return RepoPlatformInfo::single(RepoPlatformKind::Web, Some(label));
        }
    }
    if (deps.contains("vite") || deps.contains("webpack") || deps.contains("parcel") || deps.contains("@rspack/core"))
        && snap.has_file("index.html")
    {
        return RepoPlatformInfo::single(RepoPlatformKind::Web, Some("Vite / Web"));
    }

    // Node.js backend frameworks
    for (dep, label) in [
        ("@nestjs/core", "NestJS"),
        ("express", "Express"),
        ("fastify", "Fastify"),
        ("koa", "Koa"),
        ("hono", "Hono"),
        ("elysia", "Elysia"),
        ("@midwayjs/core", "Midway"),
        ("egg", "Egg.js"),
        ("@modelcontextprotocol/sdk", "MCP Server"),
    ] {
        if deps.contains(dep) {
            return RepoPlatformInfo::single(RepoPlatformKind::Backend, Some(label));
        }
    }

    if has_non_empty_bin(pkg) {
        return RepoPlatformInfo::single(RepoPlatformKind::Cli, Some("Node CLI"));
    }

    if pkg.get("exports").is_some()
        || pkg.get("main").is_some()
        || pkg.get("module").is_some()
        || pkg.get("types").is_some()
        || pkg.get("typings").is_some()
    {
        return RepoPlatformInfo::single(RepoPlatformKind::Sdk, Some("npm Package"));
    }

    if snap.has_file("index.html") {
        RepoPlatformInfo::single(RepoPlatformKind::Web, Some("Web"))
    } else {
        RepoPlatformInfo::single(RepoPlatformKind::Sdk, Some("Node.js"))
    }
}

fn detect_rust(dir: &Path) -> Option<RepoPlatformInfo> {
    let cargo = read_head_string(&dir.join("Cargo.toml"), MAX_MANIFEST_BYTES)?;
    let lower = cargo.to_ascii_lowercase();

    for crate_name in ["axum", "actix-web", "rocket", "warp", "salvo", "poem", "tonic"] {
        if contains_token(&lower, crate_name) {
            return Some(RepoPlatformInfo::single(
                RepoPlatformKind::Backend,
                Some("Rust"),
            ));
        }
    }
    for crate_name in ["tauri", "egui", "eframe", "iced", "gpui", "slint"] {
        if contains_token(&lower, crate_name) {
            return Some(RepoPlatformInfo::single(
                RepoPlatformKind::Desktop,
                Some("Rust"),
            ));
        }
    }
    for crate_name in ["dioxus", "leptos", "yew"] {
        if contains_token(&lower, crate_name) {
            return Some(RepoPlatformInfo::single(
                RepoPlatformKind::Web,
                Some("Rust · WASM"),
            ));
        }
    }

    if lower.contains("[[bin]]") || dir.join("src/main.rs").is_file() {
        return Some(RepoPlatformInfo::single(
            RepoPlatformKind::Cli,
            Some("Rust CLI"),
        ));
    }
    if lower.contains("[lib]") || dir.join("src/lib.rs").is_file() {
        return Some(RepoPlatformInfo::single(
            RepoPlatformKind::Sdk,
            Some("Rust Crate"),
        ));
    }

    Some(RepoPlatformInfo::single(RepoPlatformKind::Sdk, Some("Rust")))
}

fn detect_go(dir: &Path, snap: &DirSnapshot) -> Option<RepoPlatformInfo> {
    let gomod = read_head_string(&dir.join("go.mod"), MAX_MANIFEST_BYTES)?;
    let lower = gomod.to_ascii_lowercase();

    for marker in [
        "gin-gonic",
        "labstack/echo",
        "gofiber",
        "go-chi",
        "kratos",
        "go-zero",
        "hertz",
        "google.golang.org/grpc",
    ] {
        if lower.contains(marker) {
            return Some(RepoPlatformInfo::single(
                RepoPlatformKind::Backend,
                Some("Go"),
            ));
        }
    }
    for marker in ["spf13/cobra", "urfave/cli", "charmbracelet/bubbletea"] {
        if lower.contains(marker) {
            return Some(RepoPlatformInfo::single(
                RepoPlatformKind::Cli,
                Some("Go CLI"),
            ));
        }
    }
    if snap.has_file("main.go") || snap.has_dir("cmd") {
        Some(RepoPlatformInfo::single(
            RepoPlatformKind::Backend,
            Some("Go"),
        ))
    } else {
        Some(RepoPlatformInfo::single(
            RepoPlatformKind::Sdk,
            Some("Go Module"),
        ))
    }
}

fn detect_python(dir: &Path, snap: &DirSnapshot) -> Option<RepoPlatformInfo> {
    if snap.has_file("mkdocs.yml") {
        return Some(RepoPlatformInfo::single(
            RepoPlatformKind::Docs,
            Some("MkDocs"),
        ));
    }
    let has_pyproject = snap.has_file("pyproject.toml");
    let has_setup = snap.has_file("setup.py");
    let has_reqs = snap.has_file("requirements.txt");
    let has_manage = snap.has_file("manage.py");

    if !has_pyproject && !has_setup && !has_reqs && !has_manage {
        return None;
    }

    let mut combined = String::new();
    for rel in ["pyproject.toml", "requirements.txt", "setup.py"] {
        if let Some(txt) = read_head_string(&dir.join(rel), MAX_MANIFEST_BYTES) {
            combined.push('\n');
            combined.push_str(&txt);
        }
    }
    let lower = combined.to_ascii_lowercase();

    if has_manage || contains_token(&lower, "django") {
        return Some(RepoPlatformInfo::single(
            RepoPlatformKind::Backend,
            Some("Django"),
        ));
    }
    if contains_token(&lower, "fastapi") {
        return Some(RepoPlatformInfo::single(
            RepoPlatformKind::Backend,
            Some("FastAPI"),
        ));
    }
    if contains_token(&lower, "flask") {
        return Some(RepoPlatformInfo::single(
            RepoPlatformKind::Backend,
            Some("Flask"),
        ));
    }
    for kw in ["starlette", "tornado", "sanic", "aiohttp"] {
        if contains_token(&lower, kw) {
            return Some(RepoPlatformInfo::single(
                RepoPlatformKind::Backend,
                Some("Python"),
            ));
        }
    }
    for kw in ["pyqt", "pyside", "pyqt5", "pyqt6", "pyside6", "customtkinter", "flet"] {
        if lower.contains(kw) {
            return Some(RepoPlatformInfo::single(
                RepoPlatformKind::Desktop,
                Some("Python"),
            ));
        }
    }
    if lower.contains("[project.scripts]")
        || lower.contains("console_scripts")
        || contains_token(&lower, "click")
        || contains_token(&lower, "typer")
    {
        return Some(RepoPlatformInfo::single(
            RepoPlatformKind::Cli,
            Some("Python CLI"),
        ));
    }
    if has_pyproject || has_setup {
        return Some(RepoPlatformInfo::single(
            RepoPlatformKind::Sdk,
            Some("Python Package"),
        ));
    }
    Some(RepoPlatformInfo::single(
        RepoPlatformKind::Cli,
        Some("Python"),
    ))
}

fn detect_other_languages(dir: &Path, snap: &DirSnapshot) -> Option<RepoPlatformInfo> {
    if snap.has_file("composer.json") {
        let txt = read_head_string(&dir.join("composer.json"), MAX_MANIFEST_BYTES).unwrap_or_default();
        let fw = if txt.contains("laravel/framework") {
            "Laravel"
        } else {
            "PHP"
        };
        return Some(RepoPlatformInfo::single(RepoPlatformKind::Backend, Some(fw)));
    }

    if snap.has_file("Gemfile") {
        let txt = read_head_string(&dir.join("Gemfile"), MAX_MANIFEST_BYTES).unwrap_or_default();
        let fw = if contains_token(&txt.to_ascii_lowercase(), "rails") {
            "Rails"
        } else {
            "Ruby"
        };
        return Some(RepoPlatformInfo::single(RepoPlatformKind::Backend, Some(fw)));
    }

    if !snap.csproj_files.is_empty() || snap.has_sln {
        let txt = snap
            .csproj_files
            .first()
            .and_then(|p| read_head_string(p, MAX_MANIFEST_BYTES))
            .unwrap_or_default();
        let kind = if txt.contains("Microsoft.NET.Sdk.Web") {
            RepoPlatformKind::Backend
        } else if txt.contains("UseMaui") {
            RepoPlatformKind::CrossPlatform
        } else if txt.contains("UseWPF") || txt.contains("UseWindowsForms") || txt.contains("Avalonia") {
            RepoPlatformKind::Desktop
        } else {
            RepoPlatformKind::Sdk
        };
        let fw = if kind == RepoPlatformKind::CrossPlatform {
            ".NET MAUI"
        } else {
            ".NET"
        };
        return Some(RepoPlatformInfo::single(kind, Some(fw)));
    }

    None
}

fn has_markdown_in_one_level_subdir(dir: &Path, dirs: &[String]) -> bool {
    for sub in dirs.iter().take(12) {
        let Ok(entries) = fs::read_dir(dir.join(sub)) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if !ft.is_file() {
                continue;
            }
            if let Some(name) = entry.file_name().to_str() {
                let lower = name.to_ascii_lowercase();
                if lower.ends_with(".md") || lower.ends_with(".mdx") {
                    return true;
                }
            }
        }
    }
    false
}

fn detect_single_project_with_snapshot(
    dir: &Path,
    snap: &DirSnapshot,
    pkg: Option<&Value>,
) -> RepoPlatformInfo {
    if let Some(desktop) = detect_desktop_shell(dir, snap, pkg) {
        return desktop;
    }
    if let Some(harmony) = detect_harmony(dir, snap) {
        return harmony;
    }
    if snap.has_file("pubspec.yaml") {
        if let Some(flutter) = detect_flutter_or_dart(dir) {
            return flutter;
        }
    }
    if let Some(mini) = detect_miniprogram(dir, snap) {
        return mini;
    }
    if let Some(apple) = detect_apple_or_swift(dir, snap) {
        return apple;
    }
    if let Some(jvm) = detect_gradle_or_maven(dir, snap) {
        return jvm;
    }
    if let Some(pkg_val) = pkg {
        return detect_nodejs(dir, snap, pkg_val);
    }
    if snap.has_file("Cargo.toml") {
        if let Some(rust) = detect_rust(dir) {
            return rust;
        }
    }
    if snap.has_file("go.mod") {
        if let Some(go) = detect_go(dir, snap) {
            return go;
        }
    }
    if let Some(py) = detect_python(dir, snap) {
        return py;
    }
    if let Some(other) = detect_other_languages(dir, snap) {
        return other;
    }
    if snap.has_file("index.html") {
        return RepoPlatformInfo::single(RepoPlatformKind::Web, Some("HTML"));
    }
    if snap.has_file("Dockerfile")
        || snap.has_file("docker-compose.yml")
        || snap.has_file("docker-compose.yaml")
        || snap.has_file("compose.yml")
        || snap.has_file("compose.yaml")
    {
        return RepoPlatformInfo::single(RepoPlatformKind::Backend, Some("Docker"));
    }
    if dir.join(".obsidian").is_dir()
        || snap.md_count > 0
        || has_markdown_in_one_level_subdir(dir, &snap.dirs)
    {
        return RepoPlatformInfo::single(RepoPlatformKind::Docs, Some("Markdown"));
    }
    if snap.script_count > 0 && snap.files.len() <= snap.script_count + 2 {
        return RepoPlatformInfo::single(RepoPlatformKind::Cli, Some("Shell"));
    }

    RepoPlatformInfo::generic()
}

fn detect_single_project(dir: &Path) -> RepoPlatformInfo {
    let Some(snap) = DirSnapshot::read(dir) else {
        return RepoPlatformInfo::generic();
    };
    let pkg = if snap.has_file("package.json") {
        parse_package_json(dir)
    } else {
        None
    };
    detect_single_project_with_snapshot(dir, &snap, pkg.as_ref())
}

fn detect_workspace_framework(
    dir: &Path,
    snap: &DirSnapshot,
    pkg: Option<&Value>,
) -> Option<&'static str> {
    if snap.has_file("pnpm-workspace.yaml") {
        return Some("pnpm Workspace");
    }
    if snap.has_file("turbo.json") {
        return Some("Turborepo");
    }
    if snap.has_file("nx.json") {
        return Some("Nx");
    }
    if snap.has_file("lerna.json") {
        return Some("Lerna");
    }
    if snap.has_file("rush.json") {
        return Some("Rush");
    }
    if snap.has_file("melos.yaml") {
        return Some("Melos");
    }
    if pkg.is_some_and(has_package_workspaces) {
        return Some("Workspace");
    }
    if snap.has_file("Cargo.toml") {
        if let Some(cargo) = read_head_string(&dir.join("Cargo.toml"), MAX_MANIFEST_BYTES) {
            if cargo.contains("[workspace]") && !cargo.contains("[package]") {
                return Some("Cargo Workspace");
            }
        }
    }
    None
}

fn is_single_platform_shell_root(snap: &DirSnapshot, pkg: Option<&Value>) -> bool {
    if snap.has_file("pubspec.yaml")
        || snap.has_file("hvigorfile.ts")
        || snap.has_file("build-profile.json5")
        || snap.has_file("oh-package.json5")
        || !snap.xcodeproj_dirs.is_empty()
        || snap.has_xcworkspace
        || snap.has_file("gradlew")
        || snap.has_file("settings.gradle")
        || snap.has_file("settings.gradle.kts")
    {
        return true;
    }
    if let Some(pkg_val) = pkg {
        let deps = collect_package_deps(pkg_val);
        if deps.contains("expo")
            || deps.contains("react-native")
            || deps.contains("@tarojs/taro")
            || deps.contains("@dcloudio/uni-app")
            || deps.contains("@capacitor/core")
        {
            return true;
        }
    }
    false
}

fn collect_monorepo_probe_dirs(dir: &Path, snap: &DirSnapshot) -> Vec<PathBuf> {
    let mut targets = Vec::new();
    for container in WORKSPACE_CONTAINER_DIRS {
        if !snap.has_dir(container) {
            continue;
        }
        if let Ok(entries) = fs::read_dir(dir.join(container)) {
            let mut children: Vec<PathBuf> = entries
                .flatten()
                .filter_map(|entry| {
                    let ok = entry.file_type().ok()?.is_dir();
                    let name = entry.file_name().to_str()?.to_string();
                    if ok && !name.starts_with('.') && !SKIP_DIRS.contains(&name.as_str()) {
                        Some(entry.path())
                    } else {
                        None
                    }
                })
                .collect();
            children.sort();
            for child in children {
                targets.push(child);
                if targets.len() >= MAX_MONOREPO_PROBE_SUBDIRS {
                    return targets;
                }
            }
        }
    }

    for sub in &snap.dirs {
        if WORKSPACE_CONTAINER_DIRS.contains(&sub.as_str()) || sub.starts_with('.') {
            continue;
        }
        targets.push(dir.join(sub));
        if targets.len() >= MAX_MONOREPO_PROBE_SUBDIRS {
            break;
        }
    }
    targets
}

fn detect_monorepo_or_multi_end(
    dir: &Path,
    snap: &DirSnapshot,
    pkg: Option<&Value>,
) -> Option<RepoPlatformInfo> {
    let explicit_fw = detect_workspace_framework(dir, snap, pkg);
    let role_dir_count = snap
        .dirs
        .iter()
        .filter(|d| MULTI_END_ROLE_DIRS.contains(&d.to_ascii_lowercase().as_str()))
        .count();

    if explicit_fw.is_none()
        && (is_single_platform_shell_root(snap, pkg) || role_dir_count < 2)
    {
        return None;
    }

    let probe_dirs = collect_monorepo_probe_dirs(dir, snap);
    if probe_dirs.is_empty() {
        return explicit_fw.map(|fw| RepoPlatformInfo::single(RepoPlatformKind::Monorepo, Some(fw)));
    }

    let mut sub_platforms = Vec::new();
    let mut detected_count = 0usize;
    for sub in probe_dirs {
        let info = detect_single_project(&sub);
        if info.primary != RepoPlatformKind::Generic {
            detected_count += 1;
            if info.primary == RepoPlatformKind::CrossPlatform && !info.sub_platforms.is_empty() {
                for item in info.sub_platforms {
                    push_unique(&mut sub_platforms, item);
                }
            } else {
                push_unique(&mut sub_platforms, info.primary);
            }
        }
    }

    if sub_platforms.len() >= 2 {
        return Some(RepoPlatformInfo::with_subs(
            RepoPlatformKind::Monorepo,
            explicit_fw.or(Some("Multi-End")),
            sub_platforms,
        ));
    }

    if explicit_fw.is_some() && detected_count > 0 && sub_platforms == [RepoPlatformKind::Sdk] {
        return Some(RepoPlatformInfo::single(
            RepoPlatformKind::Sdk,
            Some("Workspace SDK"),
        ));
    }

    if let Some(fw) = explicit_fw {
        if fw != "Cargo Workspace" {
            return Some(RepoPlatformInfo::with_subs(
                RepoPlatformKind::Monorepo,
                Some(fw),
                sub_platforms,
            ));
        }
    }

    None
}

/// 离线浅层探测仓库所属交付平台与技术栈，单仓耗时控制在数毫秒内且不触发网络或 Git 进程。
pub fn detect_repo_platform(repo_path: &Path) -> RepoPlatformInfo {
    if !repo_path.is_dir() {
        return RepoPlatformInfo::generic();
    }
    let Some(snap) = DirSnapshot::read(repo_path) else {
        return RepoPlatformInfo::generic();
    };
    let pkg = if snap.has_file("package.json") {
        parse_package_json(repo_path)
    } else {
        None
    };

    // 1. 优先识别桌面外壳（确保含 package.json 与 src-tauri 的仓库稳定归类为桌面端）
    if let Some(desktop) = detect_desktop_shell(repo_path, &snap, pkg.as_ref()) {
        return desktop;
    }

    // 2. 识别 Monorepo 与多端并列复合仓（单层子目录探测，不递归）
    if let Some(monorepo) = detect_monorepo_or_multi_end(repo_path, &snap, pkg.as_ref()) {
        return monorepo;
    }

    // 3. 单工程平台识别与文档/脚本兜底
    detect_single_project_with_snapshot(repo_path, &snap, pkg.as_ref())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn write_file(base: &Path, rel: &str, content: &str) {
        let target = base.join(rel);
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(target, content).unwrap();
    }

    #[test]
    fn parses_and_serializes_platform_kinds() {
        for kind in [
            RepoPlatformKind::Ios,
            RepoPlatformKind::Macos,
            RepoPlatformKind::Android,
            RepoPlatformKind::Harmony,
            RepoPlatformKind::Desktop,
            RepoPlatformKind::Web,
            RepoPlatformKind::CrossPlatform,
            RepoPlatformKind::Miniprogram,
            RepoPlatformKind::Backend,
            RepoPlatformKind::Sdk,
            RepoPlatformKind::Cli,
            RepoPlatformKind::Docs,
            RepoPlatformKind::Monorepo,
            RepoPlatformKind::Generic,
        ] {
            let s = kind.as_str();
            assert_eq!(RepoPlatformKind::parse(s), Some(kind));
            assert_eq!(
                RepoPlatformKind::parse(&format!(" {} ", s.to_ascii_uppercase())),
                Some(kind)
            );
        }
        assert_eq!(RepoPlatformKind::parse("unknown"), None);
    }

    #[test]
    fn distinguishes_tauri_desktop_from_web_even_with_vite_package_json() {
        let dir = tempdir().unwrap();
        write_file(
            dir.path(),
            "package.json",
            r#"{"name":"monogit","dependencies":{"react":"^18.0.0","vite":"^6.0.0"}}"#,
        );
        write_file(dir.path(), "src-tauri/tauri.conf.json", "{}");
        write_file(dir.path(), "index.html", "<html></html>");

        let info = detect_repo_platform(dir.path());
        assert_eq!(info.primary, RepoPlatformKind::Desktop);
        assert_eq!(info.framework.as_deref(), Some("Tauri"));
    }

    #[test]
    fn distinguishes_xcode_ios_macos_and_multiplatform() {
        let ios_dir = tempdir().unwrap();
        write_file(
            ios_dir.path(),
            "App.xcodeproj/project.pbxproj",
            "SDKROOT = iphoneos;\nIPHONEOS_DEPLOYMENT_TARGET = 17.0;\n",
        );
        assert_eq!(
            detect_repo_platform(ios_dir.path()).primary,
            RepoPlatformKind::Ios
        );

        let mac_dir = tempdir().unwrap();
        write_file(
            mac_dir.path(),
            "MacApp.xcodeproj/project.pbxproj",
            "SDKROOT = macosx;\nMACOSX_DEPLOYMENT_TARGET = 14.0;\n",
        );
        assert_eq!(
            detect_repo_platform(mac_dir.path()).primary,
            RepoPlatformKind::Macos
        );

        let multi_dir = tempdir().unwrap();
        write_file(
            multi_dir.path(),
            "Universal.xcodeproj/project.pbxproj",
            "SDKROOT = iphoneos;\nSUPPORTED_PLATFORMS = \"macosx iphoneos\";\n",
        );
        let multi = detect_repo_platform(multi_dir.path());
        assert_eq!(multi.primary, RepoPlatformKind::CrossPlatform);
        assert_eq!(
            multi.sub_platforms,
            vec![RepoPlatformKind::Ios, RepoPlatformKind::Macos]
        );
    }

    #[test]
    fn distinguishes_android_app_android_library_kmp_and_spring_gradle() {
        let app_dir = tempdir().unwrap();
        write_file(app_dir.path(), "gradlew", "");
        write_file(
            app_dir.path(),
            "app/build.gradle.kts",
            "plugins { id(\"com.android.application\") }",
        );
        assert_eq!(
            detect_repo_platform(app_dir.path()).primary,
            RepoPlatformKind::Android
        );

        let lib_dir = tempdir().unwrap();
        write_file(lib_dir.path(), "gradlew", "");
        write_file(
            lib_dir.path(),
            "build.gradle.kts",
            "plugins { id(\"com.android.library\") }",
        );
        assert_eq!(
            detect_repo_platform(lib_dir.path()).primary,
            RepoPlatformKind::Sdk
        );

        let spring_dir = tempdir().unwrap();
        write_file(spring_dir.path(), "gradlew", "");
        write_file(
            spring_dir.path(),
            "build.gradle.kts",
            "plugins { id(\"org.springframework.boot\") }",
        );
        let spring = detect_repo_platform(spring_dir.path());
        assert_eq!(spring.primary, RepoPlatformKind::Backend);
        assert_eq!(spring.framework.as_deref(), Some("Spring Boot"));

        let kmp_dir = tempdir().unwrap();
        write_file(kmp_dir.path(), "gradlew", "");
        write_file(
            kmp_dir.path(),
            "shared/build.gradle.kts",
            "plugins { kotlin(\"multiplatform\") }\nkotlin { androidTarget(); iosArm64() }",
        );
        let kmp = detect_repo_platform(kmp_dir.path());
        assert_eq!(kmp.primary, RepoPlatformKind::CrossPlatform);
        assert_eq!(
            kmp.sub_platforms,
            vec![RepoPlatformKind::Android, RepoPlatformKind::Ios]
        );
    }

    #[test]
    fn detects_harmony_app_and_har_sdk() {
        let app_dir = tempdir().unwrap();
        write_file(app_dir.path(), "AppScope/app.json5", "{}");
        write_file(app_dir.path(), "hvigorfile.ts", "");
        assert_eq!(
            detect_repo_platform(app_dir.path()).primary,
            RepoPlatformKind::Harmony
        );

        let har_dir = tempdir().unwrap();
        write_file(har_dir.path(), "oh-package.json5", "{}");
        write_file(har_dir.path(), "hvigorfile.ts", "");
        assert_eq!(
            detect_repo_platform(har_dir.path()).primary,
            RepoPlatformKind::Sdk
        );
    }

    #[test]
    fn detects_flutter_cross_platform_and_single_target_downgrade() {
        let multi = tempdir().unwrap();
        write_file(
            multi.path(),
            "pubspec.yaml",
            "name: fitbuddy\ndependencies:\n  flutter:\n    sdk: flutter\n",
        );
        fs::create_dir_all(multi.path().join("ios")).unwrap();
        fs::create_dir_all(multi.path().join("android")).unwrap();
        fs::create_dir_all(multi.path().join("ohos")).unwrap();
        let multi_info = detect_repo_platform(multi.path());
        assert_eq!(multi_info.primary, RepoPlatformKind::CrossPlatform);
        assert_eq!(
            multi_info.sub_platforms,
            vec![
                RepoPlatformKind::Ios,
                RepoPlatformKind::Android,
                RepoPlatformKind::Harmony
            ]
        );

        let single_mac = tempdir().unwrap();
        write_file(
            single_mac.path(),
            "pubspec.yaml",
            "name: mac_tool\ndependencies:\n  flutter:\n    sdk: flutter\n",
        );
        fs::create_dir_all(single_mac.path().join("macos")).unwrap();
        let single_info = detect_repo_platform(single_mac.path());
        assert_eq!(single_info.primary, RepoPlatformKind::Macos);
    }

    #[test]
    fn detects_miniprogram_docs_web_backend_cli_and_sdk_in_node() {
        let mini = tempdir().unwrap();
        write_file(mini.path(), "project.config.json", "{}");
        write_file(mini.path(), "app.json", "{}");
        assert_eq!(
            detect_repo_platform(mini.path()).primary,
            RepoPlatformKind::Miniprogram
        );

        let docs = tempdir().unwrap();
        write_file(
            docs.path(),
            "package.json",
            r#"{"devDependencies":{"vitepress":"^1.0.0","vue":"^3.0.0"}}"#,
        );
        assert_eq!(
            detect_repo_platform(docs.path()).primary,
            RepoPlatformKind::Docs
        );

        let web = tempdir().unwrap();
        write_file(
            web.path(),
            "package.json",
            r#"{"dependencies":{"react":"^18.0.0"}}"#,
        );
        assert_eq!(
            detect_repo_platform(web.path()).primary,
            RepoPlatformKind::Web
        );

        let api = tempdir().unwrap();
        write_file(
            api.path(),
            "package.json",
            r#"{"dependencies":{"@nestjs/core":"^10.0.0"}}"#,
        );
        assert_eq!(
            detect_repo_platform(api.path()).primary,
            RepoPlatformKind::Backend
        );

        let cli = tempdir().unwrap();
        write_file(
            cli.path(),
            "package.json",
            r#"{"name":"my-cli","bin":{"mycli":"./bin/index.js"}}"#,
        );
        assert_eq!(
            detect_repo_platform(cli.path()).primary,
            RepoPlatformKind::Cli
        );

        let sdk = tempdir().unwrap();
        write_file(
            sdk.path(),
            "package.json",
            r#"{"name":"@acme/sdk","exports":{".":"./dist/index.js"}}"#,
        );
        assert_eq!(
            detect_repo_platform(sdk.path()).primary,
            RepoPlatformKind::Sdk
        );
    }

    #[test]
    fn detects_monorepo_multi_end_vs_single_kind_workspace_and_pure_docs() {
        let mono = tempdir().unwrap();
        write_file(mono.path(), "pnpm-workspace.yaml", "packages:\n  - apps/*\n");
        write_file(
            mono.path(),
            "apps/web/package.json",
            r#"{"dependencies":{"next":"^15.0.0"}}"#,
        );
        write_file(
            mono.path(),
            "apps/server/go.mod",
            "module example.com/api\nrequire github.com/gin-gonic/gin v1.9.0\n",
        );
        let mono_info = detect_repo_platform(mono.path());
        assert_eq!(mono_info.primary, RepoPlatformKind::Monorepo);
        assert_eq!(
            mono_info.sub_platforms,
            vec![RepoPlatformKind::Backend, RepoPlatformKind::Web]
        );

        let pkg_ws = tempdir().unwrap();
        write_file(pkg_ws.path(), "pnpm-workspace.yaml", "packages:\n  - packages/*\n");
        write_file(
            pkg_ws.path(),
            "packages/a/package.json",
            r#"{"name":"@ws/a","main":"index.js"}"#,
        );
        write_file(
            pkg_ws.path(),
            "packages/b/package.json",
            r#"{"name":"@ws/b","exports":{".":"./index.js"}}"#,
        );
        assert_eq!(
            detect_repo_platform(pkg_ws.path()).primary,
            RepoPlatformKind::Sdk
        );

        let md_docs = tempdir().unwrap();
        write_file(md_docs.path(), "README.md", "# Shared Docs");
        write_file(md_docs.path(), "guide/mono.md", "# Guide");
        assert_eq!(
            detect_repo_platform(md_docs.path()).primary,
            RepoPlatformKind::Docs
        );

        let empty = tempdir().unwrap();
        assert_eq!(
            detect_repo_platform(empty.path()).primary,
            RepoPlatformKind::Generic
        );
    }

    #[test]
    fn detects_rust_go_python_swift_and_shell() {
        let rust_cli = tempdir().unwrap();
        write_file(rust_cli.path(), "Cargo.toml", "[package]\nname=\"tool\"\n[[bin]]\nname=\"tool\"");
        assert_eq!(
            detect_repo_platform(rust_cli.path()).primary,
            RepoPlatformKind::Cli
        );

        let go_backend = tempdir().unwrap();
        write_file(go_backend.path(), "go.mod", "module api\nrequire github.com/gin-gonic/gin v1.9.1\n");
        assert_eq!(
            detect_repo_platform(go_backend.path()).primary,
            RepoPlatformKind::Backend
        );

        let py_api = tempdir().unwrap();
        write_file(py_api.path(), "pyproject.toml", "[project]\ndependencies=[\"fastapi\"]\n");
        assert_eq!(
            detect_repo_platform(py_api.path()).primary,
            RepoPlatformKind::Backend
        );

        let swift_pkg = tempdir().unwrap();
        write_file(swift_pkg.path(), "Package.swift", "let package = Package(products: [.library(name: \"Kit\", targets: [\"Kit\"])])");
        assert_eq!(
            detect_repo_platform(swift_pkg.path()).primary,
            RepoPlatformKind::Sdk
        );

        let shell_repo = tempdir().unwrap();
        write_file(shell_repo.path(), "deploy.sh", "#!/bin/zsh\n");
        assert_eq!(
            detect_repo_platform(shell_repo.path()).primary,
            RepoPlatformKind::Cli
        );
    }
}
