use std::collections::HashSet;
use std::env;
use std::path::{Path, PathBuf};

use crate::i18n::{pick, AppLocale};

use super::{CacheEcosystem, CacheTier};

#[derive(Debug, Clone, Copy)]
pub struct CacheRuleCandidate {
    pub rule_id: &'static str,
    pub rel_path: &'static str,
    pub ecosystem: CacheEcosystem,
    pub tier: CacheTier,
    pub hint_zh: &'static str,
    pub hint_en: &'static str,
}

impl CacheRuleCandidate {
    pub fn hint(self, locale: AppLocale) -> String {
        pick(locale, self.hint_zh, self.hint_en).to_string()
    }

    pub fn is_ambiguous(self) -> bool {
        is_ambiguous_dir_rel(self.rel_path)
    }
}

/// 仅当末端目录名属于通用产物/依赖命名（而非工具专属隐藏目录）时，才在未忽略情况下标示提醒。
pub fn is_ambiguous_dir_rel(rel_path: &str) -> bool {
    let leaf = rel_path.rsplit('/').next().unwrap_or(rel_path);
    matches!(leaf, "build" | "dist" | "target" | "out" | "vendor")
}

/// 浅层探测时跳过的已知缓存或元数据目录（避免深入 node_modules 等内部查找嵌套工程文件）。
pub fn should_skip_anchor_descent(dir_name: &str) -> bool {
    matches!(
        dir_name,
        ".git"
            | "node_modules"
            | "Pods"
            | "DerivedData"
            | "oh_modules"
            | ".venv"
            | "venv"
            | "__pycache__"
            | ".gradle"
            | ".hvigor"
            | ".dart_tool"
            | ".build"
            | ".next"
            | ".nuxt"
            | ".output"
            | ".svelte-kit"
            | ".astro"
            | ".vite"
            | ".turbo"
            | ".parcel-cache"
            | ".pytest_cache"
            | ".mypy_cache"
            | ".ruff_cache"
            | ".tox"
            | "cmake-build-debug"
            | "cmake-build-release"
            | "cmake-build-relwithdebinfo"
            | "cmake-build-minsizerel"
    )
}

#[derive(Debug)]
pub struct DirAnchors<'a> {
    pub files: &'a HashSet<String>,
    pub subdirs: &'a HashSet<String>,
    pub has_xcode_container: bool,
}

const RUST_RULES: &[CacheRuleCandidate] = &[CacheRuleCandidate {
    rule_id: "rust-target",
    rel_path: "target",
    ecosystem: CacheEcosystem::Rust,
    tier: CacheTier::BuildArtifact,
    hint_zh: "下次执行 cargo build 或 cargo check 时自动重建",
    hint_en: "Rebuilt automatically on next cargo build or cargo check",
}];

const NODE_RULES: &[CacheRuleCandidate] = &[
    CacheRuleCandidate {
        rule_id: "node-modules-cache",
        rel_path: "node_modules/.cache",
        ecosystem: CacheEcosystem::Node,
        tier: CacheTier::BuildArtifact,
        hint_zh: "下次前端开发服务或构建时自动再生",
        hint_en: "Regenerated automatically on next dev server or build run",
    },
    CacheRuleCandidate {
        rule_id: "node-dist",
        rel_path: "dist",
        ecosystem: CacheEcosystem::Node,
        tier: CacheTier::BuildArtifact,
        hint_zh: "下次执行构建命令后重新生成打包产物",
        hint_en: "Regenerated on next project build command",
    },
    CacheRuleCandidate {
        rule_id: "node-build",
        rel_path: "build",
        ecosystem: CacheEcosystem::Node,
        tier: CacheTier::BuildArtifact,
        hint_zh: "下次执行构建命令后重新生成打包产物",
        hint_en: "Regenerated on next project build command",
    },
    CacheRuleCandidate {
        rule_id: "node-next",
        rel_path: ".next",
        ecosystem: CacheEcosystem::Node,
        tier: CacheTier::BuildArtifact,
        hint_zh: "下次运行 Next.js 开发或构建时自动重建",
        hint_en: "Rebuilt automatically on next Next.js dev or build",
    },
    CacheRuleCandidate {
        rule_id: "node-nuxt",
        rel_path: ".nuxt",
        ecosystem: CacheEcosystem::Node,
        tier: CacheTier::BuildArtifact,
        hint_zh: "下次运行 Nuxt 开发或构建时自动重建",
        hint_en: "Rebuilt automatically on next Nuxt dev or build",
    },
    CacheRuleCandidate {
        rule_id: "node-output",
        rel_path: ".output",
        ecosystem: CacheEcosystem::Node,
        tier: CacheTier::BuildArtifact,
        hint_zh: "下次执行 Nitro / Nuxt 构建时重新生成",
        hint_en: "Regenerated on next Nitro / Nuxt build",
    },
    CacheRuleCandidate {
        rule_id: "node-svelte-kit",
        rel_path: ".svelte-kit",
        ecosystem: CacheEcosystem::Node,
        tier: CacheTier::BuildArtifact,
        hint_zh: "下次运行 SvelteKit 同步或构建时自动生成",
        hint_en: "Regenerated automatically by SvelteKit sync or build",
    },
    CacheRuleCandidate {
        rule_id: "node-astro",
        rel_path: ".astro",
        ecosystem: CacheEcosystem::Node,
        tier: CacheTier::BuildArtifact,
        hint_zh: "下次运行 Astro 开发或构建时自动生成",
        hint_en: "Regenerated automatically on next Astro dev or build",
    },
    CacheRuleCandidate {
        rule_id: "node-vite",
        rel_path: ".vite",
        ecosystem: CacheEcosystem::Node,
        tier: CacheTier::BuildArtifact,
        hint_zh: "下次启动 Vite 预构建时自动重建",
        hint_en: "Rebuilt automatically on next Vite pre-bundling run",
    },
    CacheRuleCandidate {
        rule_id: "node-turbo",
        rel_path: ".turbo",
        ecosystem: CacheEcosystem::Node,
        tier: CacheTier::BuildArtifact,
        hint_zh: "清理本地 Turborepo 缓存，下次构建按需重算",
        hint_en: "Clears local Turborepo cache; recomputed as needed on next build",
    },
    CacheRuleCandidate {
        rule_id: "node-parcel-cache",
        rel_path: ".parcel-cache",
        ecosystem: CacheEcosystem::Node,
        tier: CacheTier::BuildArtifact,
        hint_zh: "下次运行 Parcel 打包时自动重建",
        hint_en: "Rebuilt automatically on next Parcel bundle",
    },
    CacheRuleCandidate {
        rule_id: "node-cache",
        rel_path: ".cache",
        ecosystem: CacheEcosystem::Node,
        tier: CacheTier::BuildArtifact,
        hint_zh: "下次运行前端工具链时自动按需再生",
        hint_en: "Regenerated automatically on next frontend tooling run",
    },
    CacheRuleCandidate {
        rule_id: "node-coverage",
        rel_path: "coverage",
        ecosystem: CacheEcosystem::Node,
        tier: CacheTier::BuildArtifact,
        hint_zh: "下次执行带覆盖率报告的测试时重新生成",
        hint_en: "Regenerated when running tests with coverage",
    },
    CacheRuleCandidate {
        rule_id: "node-storybook-static",
        rel_path: "storybook-static",
        ecosystem: CacheEcosystem::Node,
        tier: CacheTier::BuildArtifact,
        hint_zh: "下次构建 Storybook 静态站点时重新生成",
        hint_en: "Regenerated when building static Storybook output",
    },
    CacheRuleCandidate {
        rule_id: "node-modules",
        rel_path: "node_modules",
        ecosystem: CacheEcosystem::Node,
        tier: CacheTier::Dependency,
        hint_zh: "清理后需执行 npm / pnpm / yarn install 重新安装依赖",
        hint_en: "Requires npm / pnpm / yarn install to restore dependencies",
    },
];

const SWIFT_PM_RULES: &[CacheRuleCandidate] = &[CacheRuleCandidate {
    rule_id: "xcode-spm-build",
    rel_path: ".build",
    ecosystem: CacheEcosystem::Xcode,
    tier: CacheTier::BuildArtifact,
    hint_zh: "下次执行 swift build 或 swift test 时自动重建",
    hint_en: "Rebuilt automatically on next swift build or swift test",
}];

const XCODE_LOCAL_DERIVED_RULES: &[CacheRuleCandidate] = &[CacheRuleCandidate {
    rule_id: "xcode-local-derived-data",
    rel_path: "DerivedData",
    ecosystem: CacheEcosystem::Xcode,
    tier: CacheTier::BuildArtifact,
    hint_zh: "下次 Xcode 构建时重新生成本地派生构建数据",
    hint_en: "Rebuilt automatically on next Xcode build",
}];

const COCOAPODS_RULES: &[CacheRuleCandidate] = &[CacheRuleCandidate {
    rule_id: "xcode-pods",
    rel_path: "Pods",
    ecosystem: CacheEcosystem::Xcode,
    tier: CacheTier::Dependency,
    hint_zh: "清理后需执行 pod install 重新安装 CocoaPods 依赖",
    hint_en: "Requires pod install to restore CocoaPods dependencies",
}];

const ANDROID_RULES: &[CacheRuleCandidate] = &[
    CacheRuleCandidate {
        rule_id: "android-gradle",
        rel_path: ".gradle",
        ecosystem: CacheEcosystem::Android,
        tier: CacheTier::BuildArtifact,
        hint_zh: "下次执行 Gradle 同步或编译时自动重建",
        hint_en: "Rebuilt automatically on next Gradle sync or build",
    },
    CacheRuleCandidate {
        rule_id: "android-build",
        rel_path: "build",
        ecosystem: CacheEcosystem::Android,
        tier: CacheTier::BuildArtifact,
        hint_zh: "下次执行 Gradle 编译时自动重新生成",
        hint_en: "Regenerated automatically on next Gradle build",
    },
    CacheRuleCandidate {
        rule_id: "android-cxx",
        rel_path: ".cxx",
        ecosystem: CacheEcosystem::Android,
        tier: CacheTier::BuildArtifact,
        hint_zh: "下次编译 NDK / C++ 原生模块时自动重建",
        hint_en: "Rebuilt automatically on next NDK / C++ native build",
    },
];

const JAVA_MAVEN_RULES: &[CacheRuleCandidate] = &[CacheRuleCandidate {
    rule_id: "java-maven-target",
    rel_path: "target",
    ecosystem: CacheEcosystem::Java,
    tier: CacheTier::BuildArtifact,
    hint_zh: "下次执行 mvn compile 或 mvn package 时自动重建",
    hint_en: "Rebuilt automatically on next mvn compile or mvn package",
}];

const HARMONY_RULES: &[CacheRuleCandidate] = &[
    CacheRuleCandidate {
        rule_id: "harmony-build",
        rel_path: "build",
        ecosystem: CacheEcosystem::Harmony,
        tier: CacheTier::BuildArtifact,
        hint_zh: "下次执行 Hvigor 构建 HAP/HSP 时自动重建",
        hint_en: "Rebuilt automatically on next Hvigor build",
    },
    CacheRuleCandidate {
        rule_id: "harmony-hvigor-cache",
        rel_path: ".hvigor/cache",
        ecosystem: CacheEcosystem::Harmony,
        tier: CacheTier::BuildArtifact,
        hint_zh: "下次 Hvigor 编译任务运行时自动重建增量缓存",
        hint_en: "Rebuilt automatically on next Hvigor incremental build",
    },
    CacheRuleCandidate {
        rule_id: "harmony-hvigor-outputs",
        rel_path: ".hvigor/outputs",
        ecosystem: CacheEcosystem::Harmony,
        tier: CacheTier::BuildArtifact,
        hint_zh: "下次 Hvigor 构建或预览时重新生成输出索引",
        hint_en: "Regenerated on next Hvigor build or preview",
    },
    CacheRuleCandidate {
        rule_id: "harmony-preview",
        rel_path: ".preview",
        ecosystem: CacheEcosystem::Harmony,
        tier: CacheTier::BuildArtifact,
        hint_zh: "下次在 DevEco Studio 中打开预览器时自动生成",
        hint_en: "Regenerated when opening DevEco Studio Previewer",
    },
    CacheRuleCandidate {
        rule_id: "harmony-oh-modules",
        rel_path: "oh_modules",
        ecosystem: CacheEcosystem::Harmony,
        tier: CacheTier::Dependency,
        hint_zh: "清理后需执行 ohpm install 重新安装鸿蒙依赖",
        hint_en: "Requires ohpm install to restore HarmonyOS dependencies",
    },
];

const PYTHON_RULES: &[CacheRuleCandidate] = &[
    CacheRuleCandidate {
        rule_id: "python-pytest-cache",
        rel_path: ".pytest_cache",
        ecosystem: CacheEcosystem::Python,
        tier: CacheTier::BuildArtifact,
        hint_zh: "下次运行 pytest 时自动重建测试状态缓存",
        hint_en: "Rebuilt automatically on next pytest run",
    },
    CacheRuleCandidate {
        rule_id: "python-mypy-cache",
        rel_path: ".mypy_cache",
        ecosystem: CacheEcosystem::Python,
        tier: CacheTier::BuildArtifact,
        hint_zh: "下次运行 mypy 类型检查时自动重建",
        hint_en: "Rebuilt automatically on next mypy check",
    },
    CacheRuleCandidate {
        rule_id: "python-ruff-cache",
        rel_path: ".ruff_cache",
        ecosystem: CacheEcosystem::Python,
        tier: CacheTier::BuildArtifact,
        hint_zh: "下次运行 ruff 检查时自动重建",
        hint_en: "Rebuilt automatically on next ruff check",
    },
    CacheRuleCandidate {
        rule_id: "python-tox",
        rel_path: ".tox",
        ecosystem: CacheEcosystem::Python,
        tier: CacheTier::BuildArtifact,
        hint_zh: "下次运行 tox 测试矩阵时重新创建测试环境",
        hint_en: "Recreated on next tox run",
    },
    CacheRuleCandidate {
        rule_id: "python-pycache",
        rel_path: "__pycache__",
        ecosystem: CacheEcosystem::Python,
        tier: CacheTier::BuildArtifact,
        hint_zh: "下次导入 Python 模块时自动重新编译字节码",
        hint_en: "Regenerated automatically on next Python module import",
    },
    CacheRuleCandidate {
        rule_id: "python-build",
        rel_path: "build",
        ecosystem: CacheEcosystem::Python,
        tier: CacheTier::BuildArtifact,
        hint_zh: "下次执行 Python 包构建时重新生成",
        hint_en: "Regenerated on next Python package build",
    },
    CacheRuleCandidate {
        rule_id: "python-dist",
        rel_path: "dist",
        ecosystem: CacheEcosystem::Python,
        tier: CacheTier::BuildArtifact,
        hint_zh: "下次构建 Python 分发包（wheel / sdist）时重新生成",
        hint_en: "Regenerated on next Python distribution build",
    },
    CacheRuleCandidate {
        rule_id: "python-dot-venv",
        rel_path: ".venv",
        ecosystem: CacheEcosystem::Python,
        tier: CacheTier::Dependency,
        hint_zh: "清理后需通过 uv sync 或 pip install 重建虚拟环境",
        hint_en: "Requires uv sync or pip install to recreate virtual environment",
    },
    CacheRuleCandidate {
        rule_id: "python-venv",
        rel_path: "venv",
        ecosystem: CacheEcosystem::Python,
        tier: CacheTier::Dependency,
        hint_zh: "清理后需重新创建虚拟环境并安装依赖",
        hint_en: "Requires recreating virtual environment and reinstalling packages",
    },
];

const CMAKE_RULES: &[CacheRuleCandidate] = &[
    CacheRuleCandidate {
        rule_id: "cmake-build-debug",
        rel_path: "cmake-build-debug",
        ecosystem: CacheEcosystem::Cmake,
        tier: CacheTier::BuildArtifact,
        hint_zh: "下次执行 CMake Debug 配置与编译时自动重建",
        hint_en: "Rebuilt automatically on next CMake Debug configure & build",
    },
    CacheRuleCandidate {
        rule_id: "cmake-build-release",
        rel_path: "cmake-build-release",
        ecosystem: CacheEcosystem::Cmake,
        tier: CacheTier::BuildArtifact,
        hint_zh: "下次执行 CMake Release 配置与编译时自动重建",
        hint_en: "Rebuilt automatically on next CMake Release configure & build",
    },
    CacheRuleCandidate {
        rule_id: "cmake-build-relwithdebinfo",
        rel_path: "cmake-build-relwithdebinfo",
        ecosystem: CacheEcosystem::Cmake,
        tier: CacheTier::BuildArtifact,
        hint_zh: "下次执行 CMake RelWithDebInfo 构建时自动重建",
        hint_en: "Rebuilt automatically on next CMake RelWithDebInfo build",
    },
    CacheRuleCandidate {
        rule_id: "cmake-build-minsizerel",
        rel_path: "cmake-build-minsizerel",
        ecosystem: CacheEcosystem::Cmake,
        tier: CacheTier::BuildArtifact,
        hint_zh: "下次执行 CMake MinSizeRel 构建时自动重建",
        hint_en: "Rebuilt automatically on next CMake MinSizeRel build",
    },
    CacheRuleCandidate {
        rule_id: "cmake-build",
        rel_path: "build",
        ecosystem: CacheEcosystem::Cmake,
        tier: CacheTier::BuildArtifact,
        hint_zh: "下次执行 CMake 配置与编译时自动重建",
        hint_en: "Rebuilt automatically on next CMake configure & build",
    },
];

const FLUTTER_RULES: &[CacheRuleCandidate] = &[
    CacheRuleCandidate {
        rule_id: "flutter-build",
        rel_path: "build",
        ecosystem: CacheEcosystem::Flutter,
        tier: CacheTier::BuildArtifact,
        hint_zh: "下次执行 flutter build 或 flutter run 时自动重建",
        hint_en: "Rebuilt automatically on next flutter build or flutter run",
    },
    CacheRuleCandidate {
        rule_id: "flutter-dart-tool",
        rel_path: ".dart_tool",
        ecosystem: CacheEcosystem::Flutter,
        tier: CacheTier::BuildArtifact,
        hint_zh: "下次执行 flutter pub get 或构建时自动再生",
        hint_en: "Regenerated automatically on next flutter pub get or build",
    },
];

/// 基于当前目录内存在的锚点文件收集适用的缓存规则候选。无匹配锚点时返回空列表。
pub fn collect_rules_for_dir(anchors: &DirAnchors<'_>) -> Vec<CacheRuleCandidate> {
    let mut rules = Vec::new();
    let has_any = |names: &[&str]| {
        names
            .iter()
            .any(|n| anchors.files.contains(*n) || anchors.subdirs.contains(*n))
    };

    if has_any(&["Cargo.toml"]) {
        rules.extend_from_slice(RUST_RULES);
    }
    if has_any(&["package.json"]) {
        rules.extend_from_slice(NODE_RULES);
    }
    if has_any(&["Package.swift"]) {
        rules.extend_from_slice(SWIFT_PM_RULES);
    }
    if anchors.has_xcode_container {
        rules.extend_from_slice(XCODE_LOCAL_DERIVED_RULES);
    }
    if has_any(&["Podfile"]) {
        rules.extend_from_slice(COCOAPODS_RULES);
    }
    if has_any(&[
        "gradlew",
        "settings.gradle",
        "settings.gradle.kts",
        "build.gradle",
        "build.gradle.kts",
    ]) {
        rules.extend_from_slice(ANDROID_RULES);
    }
    if has_any(&["pom.xml"]) {
        rules.extend_from_slice(JAVA_MAVEN_RULES);
    }
    if has_any(&["hvigorfile.ts", "build-profile.json5", "oh-package.json5"]) {
        rules.extend_from_slice(HARMONY_RULES);
    }
    if has_any(&["pyproject.toml", "setup.py", "requirements.txt", "Pipfile"]) {
        rules.extend_from_slice(PYTHON_RULES);
    }
    if has_any(&["CMakeLists.txt"]) {
        rules.extend_from_slice(CMAKE_RULES);
    }
    if has_any(&["pubspec.yaml"]) {
        rules.extend_from_slice(FLUTTER_RULES);
    }

    rules
}

pub fn default_xcode_derived_data_dir() -> Option<PathBuf> {
    env::var_os("HOME").map(|h| PathBuf::from(h).join("Library/Developer/Xcode/DerivedData"))
}

#[derive(Debug, Clone)]
pub struct GlobalCacheDef {
    pub id: &'static str,
    pub name: String,
    pub ecosystem: &'static str,
    pub primary_path: PathBuf,
    pub clean_paths: Vec<PathBuf>,
    pub clean_method: &'static str,
    pub hint: String,
}

fn first_existing_or_default(candidates: Vec<PathBuf>) -> PathBuf {
    for path in &candidates {
        if path.exists() {
            return path.clone();
        }
    }
    candidates.into_iter().next().unwrap_or_default()
}

pub fn build_global_cache_defs(
    home_dir: Option<&Path>,
    run_cache_root: &Path,
    locale: AppLocale,
) -> Vec<GlobalCacheDef> {
    let home = home_dir
        .map(Path::to_path_buf)
        .or_else(|| env::var_os("HOME").map(PathBuf::from))
        .unwrap_or_else(|| PathBuf::from("/"));

    let cargo_paths = vec![
        home.join(".cargo/registry/cache"),
        home.join(".cargo/registry/src"),
        home.join(".cargo/git/checkouts"),
    ];
    let cargo_primary = first_existing_or_default(cargo_paths.clone());

    let pnpm_primary = first_existing_or_default(vec![
        home.join("Library/pnpm/store"),
        home.join(".local/share/pnpm/store"),
        home.join(".pnpm-store"),
    ]);

    let yarn_primary = first_existing_or_default(vec![
        home.join("Library/Caches/Yarn"),
        home.join(".cache/yarn"),
    ]);

    let uv_primary = first_existing_or_default(vec![
        home.join("Library/Caches/uv"),
        home.join(".cache/uv"),
    ]);

    let pip_primary = first_existing_or_default(vec![
        home.join("Library/Caches/pip"),
        home.join(".cache/pip"),
    ]);

    let xcode_sim = home.join("Library/Developer/CoreSimulator/Caches");
    let xcode_dev = home.join("Library/Developer/Xcode/iOS DeviceSupport");
    let swiftpm = home.join("Library/Caches/org.swift.swiftpm");
    let cocoapods = home.join("Library/Caches/CocoaPods");
    let gradle = home.join(".gradle/caches");
    let maven = home.join(".m2/repository");
    let npm = home.join(".npm");
    let homebrew = home.join("Library/Caches/Homebrew");
    let hvigor_proj = home.join(".hvigor/project_caches");
    let ohpm = home.join(".ohpm/cache");

    vec![
        GlobalCacheDef {
            id: "xcode-simulator-caches",
            name: pick(locale, "Xcode 模拟器缓存", "Xcode Simulator Caches").to_string(),
            ecosystem: "xcode",
            primary_path: xcode_sim.clone(),
            clean_paths: vec![xcode_sim],
            clean_method: "remove-dir",
            hint: pick(
                locale,
                "清理 CoreSimulator 运行时系统镜像缓存，不影响已安装的应用数据",
                "Clears CoreSimulator dyld/runtime caches without removing simulator user data",
            )
            .to_string(),
        },
        GlobalCacheDef {
            id: "xcode-device-support",
            name: pick(locale, "Xcode 真机调试符号", "Xcode DeviceSupport").to_string(),
            ecosystem: "xcode",
            primary_path: xcode_dev.clone(),
            clean_paths: vec![xcode_dev],
            clean_method: "remove-dir",
            hint: pick(
                locale,
                "清理旧版 iOS 真机调试符号；下次连接对应设备时会自动重新拉取",
                "Clears iOS device debugging symbols; re-downloaded when reconnecting devices",
            )
            .to_string(),
        },
        GlobalCacheDef {
            id: "swiftpm-cache",
            name: pick(locale, "SwiftPM 全局缓存", "SwiftPM Cache").to_string(),
            ecosystem: "xcode",
            primary_path: swiftpm.clone(),
            clean_paths: vec![swiftpm],
            clean_method: "remove-dir",
            hint: pick(
                locale,
                "清理 Swift Package Manager 全局下载缓存，不影响已解析项目",
                "Clears SwiftPM global package cache; resolved packages will re-fetch as needed",
            )
            .to_string(),
        },
        GlobalCacheDef {
            id: "cocoapods-cache",
            name: pick(locale, "CocoaPods 全局缓存", "CocoaPods Cache").to_string(),
            ecosystem: "xcode",
            primary_path: cocoapods.clone(),
            clean_paths: vec![cocoapods],
            clean_method: "remove-dir",
            hint: pick(
                locale,
                "清理 CocoaPods Podspec 与源码缓存，下次 pod install 按需重新下载",
                "Clears CocoaPods cache; re-fetched on next pod install",
            )
            .to_string(),
        },
        GlobalCacheDef {
            id: "gradle-caches",
            name: pick(locale, "Gradle 全局依赖缓存", "Gradle Caches").to_string(),
            ecosystem: "android",
            primary_path: gradle.clone(),
            clean_paths: vec![gradle],
            clean_method: "remove-dir",
            hint: pick(
                locale,
                "仅清理 ~/.gradle/caches 依赖与编译缓存，保留 wrapper 与配置",
                "Clears ~/.gradle/caches only while preserving wrapper and gradle.properties",
            )
            .to_string(),
        },
        GlobalCacheDef {
            id: "maven-repo",
            name: pick(locale, "Maven 本地仓库缓存", "Maven Local Repository").to_string(),
            ecosystem: "java",
            primary_path: maven.clone(),
            clean_paths: vec![maven],
            clean_method: "remove-dir",
            hint: pick(
                locale,
                "清理 ~/.m2/repository 缓存构件，下次 Maven/Gradle 构建重新拉取",
                "Clears ~/.m2/repository artifacts; re-fetched on next Maven/Gradle build",
            )
            .to_string(),
        },
        GlobalCacheDef {
            id: "cargo-registry",
            name: pick(locale, "Cargo 注册表与源码缓存", "Cargo Registry & Git Cache")
                .to_string(),
            ecosystem: "rust",
            primary_path: cargo_primary,
            clean_paths: cargo_paths,
            clean_method: "remove-dir",
            hint: pick(
                locale,
                "仅清理 registry/cache、registry/src 与 git/checkouts，绝不触碰 bin 与 config.toml",
                "Clears only registry/cache, registry/src, and git/checkouts; never touches bin or config.toml",
            )
            .to_string(),
        },
        GlobalCacheDef {
            id: "npm-cache",
            name: pick(locale, "npm 全局缓存", "npm Cache").to_string(),
            ecosystem: "node",
            primary_path: npm.clone(),
            clean_paths: vec![npm],
            clean_method: "remove-dir",
            hint: pick(
                locale,
                "清理 ~/.npm 全局压缩包与临时缓存，保留 ~/.npmrc 用户配置",
                "Clears ~/.npm tarball cache while preserving ~/.npmrc configuration",
            )
            .to_string(),
        },
        GlobalCacheDef {
            id: "pnpm-store",
            name: pick(locale, "pnpm 全局存储裁剪", "pnpm Store Prune").to_string(),
            ecosystem: "node",
            primary_path: pnpm_primary.clone(),
            clean_paths: vec![pnpm_primary],
            clean_method: "command",
            hint: pick(
                locale,
                "调用官方 pnpm store prune 安全裁剪孤立包，绝不破坏硬链接",
                "Runs official `pnpm store prune` to safely remove unreferenced packages without breaking hardlinks",
            )
            .to_string(),
        },
        GlobalCacheDef {
            id: "yarn-cache",
            name: pick(locale, "Yarn 全局缓存", "Yarn Cache").to_string(),
            ecosystem: "node",
            primary_path: yarn_primary.clone(),
            clean_paths: vec![yarn_primary],
            clean_method: "remove-dir",
            hint: pick(
                locale,
                "清理 Yarn 全局离线缓存目录，下次安装依赖时按需重新下载",
                "Clears Yarn global cache directory; re-downloaded when installing packages",
            )
            .to_string(),
        },
        GlobalCacheDef {
            id: "uv-cache",
            name: pick(locale, "uv 全局缓存", "uv Cache").to_string(),
            ecosystem: "python",
            primary_path: uv_primary.clone(),
            clean_paths: vec![uv_primary],
            clean_method: "command",
            hint: pick(
                locale,
                "调用 uv cache clean（缺失 CLI 时安全清理缓存目录）",
                "Runs `uv cache clean` (with safe cache directory fallback if uv is unavailable)",
            )
            .to_string(),
        },
        GlobalCacheDef {
            id: "pip-cache",
            name: pick(locale, "pip 全局缓存", "pip Cache").to_string(),
            ecosystem: "python",
            primary_path: pip_primary.clone(),
            clean_paths: vec![pip_primary],
            clean_method: "remove-dir",
            hint: pick(
                locale,
                "清理 pip 下载轮子与 HTTP 缓存，不影响已有虚拟环境",
                "Clears pip wheel and HTTP cache without affecting existing virtualenvs",
            )
            .to_string(),
        },
        GlobalCacheDef {
            id: "homebrew-cache",
            name: pick(locale, "Homebrew 下载缓存", "Homebrew Cache").to_string(),
            ecosystem: "homebrew",
            primary_path: homebrew.clone(),
            clean_paths: vec![homebrew],
            clean_method: "command",
            hint: pick(
                locale,
                "调用 brew cleanup -s 清理旧版本安装包与下载缓存",
                "Runs `brew cleanup -s` to clear stale bottles and downloads",
            )
            .to_string(),
        },
        GlobalCacheDef {
            id: "hvigor-project-caches",
            name: pick(locale, "Hvigor 项目级全局缓存", "Hvigor Project Caches")
                .to_string(),
            ecosystem: "harmony",
            primary_path: hvigor_proj.clone(),
            clean_paths: vec![hvigor_proj],
            clean_method: "remove-dir",
            hint: pick(
                locale,
                "仅清理 ~/.hvigor/project_caches，保留 wrapper、daemon 与元信息",
                "Clears only ~/.hvigor/project_caches while keeping wrapper, daemon, and metadata intact",
            )
            .to_string(),
        },
        GlobalCacheDef {
            id: "ohpm-cache",
            name: pick(locale, "OHPM 全局缓存", "OHPM Cache").to_string(),
            ecosystem: "harmony",
            primary_path: ohpm.clone(),
            clean_paths: vec![ohpm],
            clean_method: "remove-dir",
            hint: pick(
                locale,
                "仅清理 ~/.ohpm/cache 下载缓存，绝不删除 .ohpmrc 源配置",
                "Clears only ~/.ohpm/cache while preserving .ohpmrc registry configuration",
            )
            .to_string(),
        },
        GlobalCacheDef {
            id: "monogit-runner-cache",
            name: pick(locale, "MonoGit 运行器共享缓存", "MonoGit Runner Cache")
                .to_string(),
            ecosystem: "monogit-runner",
            primary_path: run_cache_root.to_path_buf(),
            clean_paths: vec![
                run_cache_root.join("derived-data"),
                run_cache_root.join("spm"),
                run_cache_root.join("cargo"),
            ],
            clean_method: "remove-dir",
            hint: pick(
                locale,
                "清理 MonoGit 工作树运行器共享的 DerivedData、SPM 与 Cargo 编译缓存",
                "Clears MonoGit worktree runner shared DerivedData, SPM, and Cargo caches",
            )
            .to_string(),
        },
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn no_anchor_matches_nothing() {
        let files = HashSet::new();
        let subdirs = HashSet::new();
        let rules = collect_rules_for_dir(&DirAnchors {
            files: &files,
            subdirs: &subdirs,
            has_xcode_container: false,
        });
        assert!(rules.is_empty());
    }

    #[test]
    fn anchor_rules_match_expected_ecosystems_and_ambiguity_flags() {
        let files = HashSet::from(["Cargo.toml".to_string(), "package.json".to_string()]);
        let subdirs = HashSet::new();
        let rules = collect_rules_for_dir(&DirAnchors {
            files: &files,
            subdirs: &subdirs,
            has_xcode_container: false,
        });
        let ids: HashSet<&str> = rules.iter().map(|r| r.rule_id).collect();
        assert!(ids.contains("rust-target"));
        assert!(ids.contains("node-dist"));
        assert!(ids.contains("node-modules-cache"));
        assert!(ids.contains("node-modules"));

        let target_rule = rules.iter().find(|r| r.rule_id == "rust-target").unwrap();
        assert!(target_rule.is_ambiguous());
        let nm_rule = rules.iter().find(|r| r.rule_id == "node-modules").unwrap();
        assert!(!nm_rule.is_ambiguous());
        let next_rule = rules.iter().find(|r| r.rule_id == "node-next").unwrap();
        assert!(!next_rule.is_ambiguous());
    }

    #[test]
    fn global_whitelist_never_targets_protected_config_or_bin_paths() {
        let tmp = tempfile::tempdir().unwrap();
        let defs = build_global_cache_defs(Some(tmp.path()), &tmp.path().join("run-cache"), AppLocale::En);
        assert_eq!(defs.len(), 16);

        let cargo = defs.iter().find(|d| d.id == "cargo-registry").unwrap();
        assert!(cargo
            .clean_paths
            .iter()
            .all(|p| !p.ends_with("bin") && !p.ends_with("config.toml")));

        let pnpm = defs.iter().find(|d| d.id == "pnpm-store").unwrap();
        assert_eq!(pnpm.clean_method, "command");

        let hvigor = defs.iter().find(|d| d.id == "hvigor-project-caches").unwrap();
        assert_eq!(hvigor.clean_paths, vec![tmp.path().join(".hvigor/project_caches")]);

        let ohpm = defs.iter().find(|d| d.id == "ohpm-cache").unwrap();
        assert_eq!(ohpm.clean_paths, vec![tmp.path().join(".ohpm/cache")]);
    }
}
