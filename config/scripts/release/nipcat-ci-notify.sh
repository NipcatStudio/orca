#!/usr/bin/env bash
set -euo pipefail

verify_output=''
cleanup() {
  if [[ -n "$verify_output" ]]; then
    rm -f "$verify_output"
  fi
}
trap cleanup EXIT

state=unknown
detail='无法核实发布状态。'
tag=${TAG:-}
windows=unknown
mac=unknown

if [[ "${CI_NOTIFY_FLOW:-}" == backfill && "${BACKFILL_SKIP:-}" == true ]]; then
  state=silent
  detail='完整发布资产此前已就绪，本次补传已跳过。'
else
  if [[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+-nipcat\.[0-9]+$ ]]; then
    if release=$(gh api "repos/NipcatStudio/orca/releases/tags/$tag"); then
      windows=$(printf '%s' "$release" | python3 -c '
import json, sys
r = json.load(sys.stdin)
if r.get("tag_name") != sys.argv[1] or r.get("draft") is not False or r.get("prerelease") is not False:
    print("unknown")
else:
    available = {a["name"] for a in r.get("assets", []) if a.get("state") == "uploaded" and a.get("size", 0) > 0}
    print("ready" if {"orca-windows-setup.exe", "orca-windows-setup.exe.blockmap", "latest.yml", "stable.yml"} <= available else "missing")
' "$tag") || windows=unknown
      if [[ "$windows" != unknown ]] && RUNNER_TEMP="${RUNNER_TEMP:-${TMPDIR:-/tmp}}" bash config/scripts/release/nipcat-mac-policy.sh; then
        verify_output=$(mktemp)
        if GITHUB_OUTPUT="$verify_output" GITHUB_STEP_SUMMARY=/dev/null RUNNER_TEMP="${RUNNER_TEMP:-${TMPDIR:-/tmp}}" node config/scripts/release/nipcat-mac-race.mjs --preflight; then
          if grep -Fxq 'skip=true' "$verify_output"; then
            mac=ready
          elif grep -Fxq 'skip=false' "$verify_output"; then
            mac=missing
          fi
        fi
        rm -f "$verify_output"
        verify_output=''
      fi
    fi
  fi

  # Evaluate current-run failures before asset readiness so a failed job never masks as complete.
  if [[ "${CI_NOTIFY_FLOW:-}" == release && "${PREPARE_RESULT:-}" == failure ]]; then
    state=failed
    detail='发版准备失败；请检查标签、隐私检查与版本配置。'
  elif [[ "${CI_NOTIFY_FLOW:-}" == release && ( "${WINDOWS_RESULT:-}" == failure || "${MACOS_RESULT:-}" == failure || "${PUBLISH_RESULT:-}" == failure ) ]]; then
    state=failed
    detail='发版构建或发布失败；请查看失败 job。'
  elif [[ "${CI_NOTIFY_FLOW:-}" == release && "${MAC_QUEUE:-}" == false ]]; then
    state=failed
    detail='Windows 发布后的 Mac 补传派发失败，需要检查恢复路径。'
  elif [[ "${CI_NOTIFY_FLOW:-}" == backfill && ( "${ROUTE_RESULT:-}" == failure || "${BUILD_RESULT:-}" == failure || "${UPLOAD_RESULT:-}" == failure || "${RECONCILE_RESULT:-}" == failure ) ]]; then
    state=failed
    detail='Mac 补传路由、构建、上传或恢复失败；请查看失败 job。'
  elif [[ "$windows" == ready && "$mac" == ready ]]; then
    state=complete
    detail='已核实同一版本 Windows 安装包及更新清单、macOS 安装包及更新清单均完整。'
  elif [[ "${CI_NOTIFY_FLOW:-}" == release ]]; then
    if [[ "${MAC_QUEUE:-}" == true ]]; then
      state=pending
      detail='Mac 补传已派发，等待产品侧验证。'
    elif [[ "${WINDOWS_ONLY:-}" == true || "${TARGET_PLATFORMS:-}" == macos ]]; then
      state=silent
      detail='单平台修复或显式关闭补传，不应报告全平台发布成功。'
    fi
  elif [[ "${CI_NOTIFY_FLOW:-}" == backfill ]]; then
    if [[ "${BUILD_RESULT:-}" == cancelled || "${BUILD_RESULT:-}" == abandoned ]]; then
      if [[ "${CLOUD_ATTEMPT:-}" == 3 && "$mac" != ready ]]; then
        state=failed
        detail='Mac 云构建队列恢复次数已耗尽，安装包仍缺失。'
      else
        state=pending
        detail='云构建取消、放弃或恢复尚未结论，不重复报告。'
      fi
    elif [[ "$mac" == ready ]]; then
      state=pending
      detail='Mac 资产已核实，Windows 资产尚未核实；非全平台完成。'
    fi
  fi
fi

export CI_NOTIFY_TAG="$tag"
export CI_NOTIFY_STATE="$state"
export CI_NOTIFY_DETAIL="$detail"
python3 config/scripts/release/nipcat-ci-notify.py
