#!/usr/bin/env bash
set -euo pipefail

fail() {
    printf 'Android release blocked: %s\n' "$*" >&2
    exit 1
}

[[ $# -eq 2 ]] || fail "usage: bash apps/android/release.sh PREVIOUS_APK EMULATOR_SERIAL"
previous_apk=$1
serial=$2
[[ -f "$previous_apk" ]] || fail "previous release APK not found"
[[ "$serial" =~ ^emulator-[0-9]+$ ]] || fail "a disposable Android emulator is required"

android_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
output_dir="$android_dir/../../dist/android"
package_id=ai.youbrain.mobile
sdk_root=${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}
[[ -n "$sdk_root" ]] || fail "set ANDROID_HOME to the Android SDK directory"
aapt="$sdk_root/build-tools/35.0.0/aapt"
apksigner="$sdk_root/build-tools/35.0.0/apksigner"
adb="$sdk_root/platform-tools/adb"
for tool in "$aapt" "$apksigner" "$adb"; do
    [[ -x "$tool" ]] || fail "missing SDK tool: $tool"
done

read -r expected_fingerprint < "$android_dir/release-signing.sha256"
[[ "$expected_fingerprint" =~ ^[0-9a-f]{64}$ ]] || fail "invalid published certificate fingerprint"

verify_signer() {
    local report fingerprint
    report=$("$apksigner" verify --print-certs "$1") || fail "APK signature verification failed: $1"
    fingerprint=$(printf '%s\n' "$report" | awk '/^Signer #[0-9]+ certificate SHA-256 digest:/ {print $NF}')
    [[ "$fingerprint" == "$expected_fingerprint" ]] || fail "APK signing certificate does not match the published one: $1"
}

apk_metadata() {
    "$aapt" dump badging "$1" |
        sed -n "s/^package: name='\([^']*\)' versionCode='\([0-9]*\)' versionName='\([^']*\)'.*/\1 \2 \3/p"
}

device() {
    "$adb" -s "$serial" "$@"
}

launch_app() {
    local result
    result=$(device shell am start -W --user 0 -n "$package_id/.MainActivity" | tr -d '\r') || fail "app did not launch"
    printf '%s\n' "$result" | grep -Fxq 'Status: ok' || fail "app did not launch"
    device shell pidof "$package_id" >/dev/null || fail "app process exited on launch"
}

verify_signer "$previous_apk"
previous_metadata=$(apk_metadata "$previous_apk")
read -r previous_package previous_code _ <<< "$previous_metadata"
[[ "$previous_package" == "$package_id" && "$previous_code" =~ ^[1-9][0-9]*$ ]] || fail "invalid previous release metadata"

for existing in "$output_dir"/you-brain-mobile-*.apk; do
    [[ -f "$existing" && "${existing##*/}" =~ ^you-brain-mobile-[0-9]+\.[0-9]+\.[0-9]+\.apk$ ]] || continue
    existing_metadata=$(apk_metadata "$existing")
    read -r existing_package existing_code _ <<< "$existing_metadata"
    [[ "$existing_package" == "$package_id" && "$existing_code" =~ ^[1-9][0-9]*$ ]] || fail "invalid existing release metadata"
    (( previous_code >= existing_code )) || fail "use the most recent published APK as the upgrade baseline"
done

(cd "$android_dir" && ./gradlew verifyReleaseSigning)
[[ "$(device shell getprop sys.boot_completed | tr -d '\r')" == 1 ]] || fail "emulator must be fully booted"
installed=$(device shell pm list packages --user 0 -u "$package_id" | tr -d '\r')
if printf '%s\n' "$installed" | grep -Fxq "package:$package_id"; then
    fail "the test emulator must not already contain U-Brain"
fi

(cd "$android_dir" && ./gradlew testDebugUnitTest && ./gradlew assembleRelease)

mkdir -p "$output_dir"
staging_dir=$(mktemp -d "$output_dir/.release.XXXXXXXX")
test_install_started=0
cleanup() {
    if (( test_install_started )); then
        device uninstall "$package_id" >/dev/null 2>&1 || true
    fi
    rm -rf -- "$staging_dir"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

candidate="$staging_dir/candidate.apk"
cp "$android_dir/app/build/outputs/apk/release/app-release.apk" "$candidate"
verify_signer "$candidate"
candidate_metadata=$(apk_metadata "$candidate")
read -r candidate_package candidate_code candidate_version <<< "$candidate_metadata"
[[ "$candidate_package" == "$package_id" ]] || fail "application ID changed"
[[ "$candidate_code" =~ ^[1-9][0-9]*$ && "$candidate_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "invalid release version"
(( candidate_code > previous_code )) || fail "versionCode must be greater than the previous release"
destination="$output_dir/you-brain-mobile-$candidate_version.apk"
[[ ! -e "$destination" && ! -L "$destination" ]] || fail "refusing to overwrite an existing release"

test_install_started=1
device install "$candidate"
launch_app
device uninstall "$package_id"
device install "$previous_apk"
launch_app
device install -r "$candidate"
launch_app
device uninstall "$package_id"
test_install_started=0

ln -n "$candidate" "$destination" || fail "could not publish the tested APK without overwriting"
[[ "$candidate" -ef "$destination" ]] || fail "published APK does not match the tested APK"
printf 'Verified clean install and upgrade: %s\n' "$destination"
