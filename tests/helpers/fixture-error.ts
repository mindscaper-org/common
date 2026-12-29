/* SPDX-License-Identifier: AGPL-3.0-only */

export function fixtureError<Fields extends object>(message: string | undefined, fields: Fields): Error & Fields {
	const error = new Error(message);
	Error.captureStackTrace(error, fixtureError);
	return Object.assign(error, fields);
}
