use std::collections::HashSet;
use std::env;
use std::path::PathBuf;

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
}
