#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Install Debian packages on a GitHub Actions runner without letting a stalled
# Ubuntu mirror consume the job's whole time budget.
#
# GitHub's runners resolve the archive through /etc/apt/apt-mirrors.txt, which
# names the Azure mirror first and archive.ubuntu.com as the fallback. When the
# Azure mirror stops answering, apt falls back to archive.ubuntu.com, and that
# transfer has been observed to trickle rather than fail: apt's own inactivity
# timeout never fires, apt-get never returns, and the job is killed at its
# timeout-minutes limit having installed nothing at all. Two guards close that
# off here. Packages the runner image already carries are never fetched, so the
# common case does no network work; and every apt-get that does run is bounded
# by a wall clock and retried against a fresh mirror connection.

set -euo pipefail

install_options=(--yes)
if [[ "${1:-}" == '--no-install-recommends' ]]; then
	install_options+=(--no-install-recommends)
	shift
fi

if [[ "$#" -eq 0 ]]; then
	echo 'ci-apt-install.sh needs at least one package name.' >&2
	exit 64
fi

# Playwright's simulated inventory includes upgrades as well as absent packages.
# That caller must install its complete inventory before verifying it again.
# Other callers retain the fast path for packages the runner already carries.
require_all="${CI_APT_REQUIRE_ALL:-0}"
if [[ "$require_all" != '0' && "$require_all" != '1' ]]; then
	echo 'CI_APT_REQUIRE_ALL must be 0 or 1.' >&2
	exit 64
fi

missing=()
for package in "$@"; do
	status="$(dpkg-query --show --showformat='${db:Status-Status}' "$package" 2>/dev/null || true)"
	if [[ "$require_all" == '1' || "$status" != 'installed' ]]; then
		missing+=("$package")
	fi
done

if [[ "${#missing[@]}" -eq 0 ]]; then
	echo "Already present on the runner image, skipping apt: $*"
	exit 0
fi

echo "Installing from the Ubuntu archive: ${missing[*]}"

timeout_seconds="${CI_APT_TIMEOUT_SECONDS:-300}"
install_timeout_seconds="${CI_APT_INSTALL_TIMEOUT_SECONDS:-$timeout_seconds}"
attempt_limit="${CI_APT_ATTEMPTS:-3}"
retry_delay_seconds="${CI_APT_RETRY_DELAY_SECONDS:-10}"
kill_after=30
if [[ "$require_all" == '1' ]]; then
	kill_after=5
fi

# Bound apt's own waits too, so a mirror that answers slowly is abandoned inside
# an attempt rather than at the wall clock on every single one of them.
apt_options=(
	-o 'Acquire::Retries=2'
	-o 'Acquire::http::Timeout=30'
	-o 'Acquire::https::Timeout=30'
	-o 'DPkg::Lock::Timeout=60'
)

# A transfer that keeps trickling data can hit our wall clock before apt's
# inactivity timeout. On hosted runners, let the configured public archive try
# the remaining packages first while keeping the other Ubuntu mirrors available.
prefer_public_ubuntu_archive() {
	local mirror_file=/etc/apt/apt-mirrors.txt
	local mirrors
	local azure='(https?://azure\.archive\.ubuntu\.com/ubuntu/?[[:space:]]+)priority:1'
	if [[ "${RUNNER_ENVIRONMENT:-}" != 'github-hosted' ]] || ! mirrors="$(sudo cat "$mirror_file" 2>/dev/null)"; then
		return 0
	fi
	if grep -Eq "^${azure}$" <<< "$mirrors" \
		&& grep -Eq '^https://archive\.ubuntu\.com/ubuntu/?([[:space:]]|$)' <<< "$mirrors" \
		&& sudo sed -i -E "s#^${azure}\$#\\1priority:99#" "$mirror_file"; then
		echo 'Preferring the configured public Ubuntu archive for the remaining downloads.'
	fi
}

# `repairs_dpkg` asks for a `dpkg --configure -a` between attempts. Only the
# install needs it: the wall clock can land between unpack and configure, and a
# retry that inherits a half-applied database fails no matter how healthy the
# mirror has become by then.
run_apt() {
	local description="$1"
	local repairs_dpkg="$2"
	local deadline="$3"
	shift 3
	local attempt
	local status=1
	for ((attempt = 1; attempt <= attempt_limit; attempt++)); do
		if ((attempt > 1)) && [[ "$repairs_dpkg" == 'repair' ]]; then
			# A no-op when the database is already consistent.
			if [[ "$require_all" == '1' ]]; then
				# Leave room for all four bounded apt attempts inside this
				# caller's outer deadline, including an interrupted repair.
				sudo timeout --kill-after=5s 30s dpkg --configure -a || true
			else
				sudo dpkg --configure -a || true
			fi
		fi
		# SIGTERM first so apt can unwind its own transaction; SIGKILL only for a
		# process that ignored it.
		if sudo timeout "--kill-after=${kill_after}s" "$deadline" apt-get "${apt_options[@]}" "$@"; then
			return 0
		else
			status=$?
		fi
		echo "$description failed with exit $status (attempt $attempt of $attempt_limit)." >&2
		if ((attempt < attempt_limit)); then
			if ((status == 124 || status == 137)); then
				prefer_public_ubuntu_archive
			fi
			sleep "$retry_delay_seconds"
		fi
	done
	echo "$description failed after $attempt_limit attempts (last exit $status)." >&2
	return 1
}

run_apt 'apt-get update' no-repair "$timeout_seconds" update
run_apt 'apt-get install' repair "$install_timeout_seconds" install "${install_options[@]}" "${missing[@]}"
