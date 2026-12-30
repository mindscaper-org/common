/* SPDX-License-Identifier: AGPL-3.0-only */

type ReactActFlag = { IS_REACT_ACT_ENVIRONMENT?: boolean };

export function captureReactActEnvironment(target: ReactActFlag = globalThis as typeof globalThis & ReactActFlag) {
	const previous = target.IS_REACT_ACT_ENVIRONMENT;
	return {
		enable() { target.IS_REACT_ACT_ENVIRONMENT = true; },
		restore() { target.IS_REACT_ACT_ENVIRONMENT = previous; },
	};
}

export function enableReactActEnvironment(target?: ReactActFlag): () => void {
	const environment = captureReactActEnvironment(target);
	environment.enable();
	return environment.restore;
}
