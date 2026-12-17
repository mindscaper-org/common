/* SPDX-License-Identifier: AGPL-3.0-only */

const MAX_AUP4_GROUP_NUMBER = 0x7fff_ffff;

export function aup4GroupId(value: unknown): string | null {
	const id = typeof value === 'bigint' ? Number(value) : value;
	return typeof id === 'number' && Number.isInteger(id) && id >= 0 && id <= MAX_AUP4_GROUP_NUMBER
		? `aup4-group-${id}`
		: null;
}

type GroupId = string | number;

/** Allocate label and clip group numbers in the same project-local namespace. */
export function createAup4GroupNumberMap(project: {
	readonly clips?: readonly { readonly groupId?: GroupId | null }[];
	readonly tracks?: readonly { readonly labels?: readonly { readonly groupId?: GroupId | null }[] }[];
}): ReadonlyMap<GroupId, number> {
	const groupIds = new Set<GroupId>();
	for (const clip of project.clips ?? []) add(clip.groupId);
	for (const track of project.tracks ?? []) for (const label of track.labels ?? []) add(label.groupId);
	const ordered = [...groupIds].sort(compareGroupIds);
	const result = new Map<GroupId, number>();
	const used = new Set<number>();
	for (const id of ordered) {
		const number = typeof id === 'number' ? id : Number(/^aup4-group-(\d+)$/u.exec(id)?.[1]);
		if (!Number.isInteger(number) || number > MAX_AUP4_GROUP_NUMBER || used.has(number)) continue;
		result.set(id, number);
		used.add(number);
	}
	let candidate = 0;
	for (const id of ordered) {
		if (result.has(id)) continue;
		while (used.has(candidate)) candidate += 1;
		result.set(id, candidate++);
	}
	return result;

	function add(id: GroupId | null | undefined): void {
		if ((typeof id === 'number' && Number.isSafeInteger(id) && id >= 0) || (typeof id === 'string' && id.length)) groupIds.add(id);
	}
}

function compareGroupIds(left: GroupId, right: GroupId): number {
	const leftKey = `${typeof left}:${String(left)}`;
	const rightKey = `${typeof right}:${String(right)}`;
	return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
}
