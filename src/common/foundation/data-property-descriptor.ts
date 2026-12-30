/* SPDX-License-Identifier: AGPL-3.0-only */

type DataPropertyDescriptor = PropertyDescriptor & Required<Pick<PropertyDescriptor, 'value'>>;

/** Check a descriptor without reading its value or invoking an accessor. */
export function isDataPropertyDescriptor(
	descriptor: PropertyDescriptor | undefined,
): descriptor is DataPropertyDescriptor {
	return descriptor !== undefined && Object.hasOwn(descriptor, 'value');
}

export function isEnumerableDataPropertyDescriptor(
	descriptor: PropertyDescriptor | undefined,
): descriptor is DataPropertyDescriptor & { enumerable: true } {
	return descriptor?.enumerable === true && Object.hasOwn(descriptor, 'value');
}

export function ownDataDescriptor(value: unknown, key: PropertyKey) {
	const descriptor = Object.getOwnPropertyDescriptor(value, key);
	return isDataPropertyDescriptor(descriptor) ? descriptor : undefined;
}

export function ownEnumerableDataDescriptor(value: unknown, key: PropertyKey) {
	const descriptor = Object.getOwnPropertyDescriptor(value, key);
	return isEnumerableDataPropertyDescriptor(descriptor) ? descriptor : undefined;
}
