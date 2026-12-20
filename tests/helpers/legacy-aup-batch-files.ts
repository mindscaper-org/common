/* SPDX-License-Identifier: AGPL-3.0-only */

export function legacyAupBatchMember(title: string, blockName: string, samples: readonly number[]) {
	const project = new File([`<project rate="48000" projname="${title}_data">
		<wavetrack name="${title} voice" rate="48000"><waveclip offset="0.125">
		<sequence numsamples="4"><waveblock start="0"><simpleblockfile filename="${blockName}" len="4"/>
		</waveblock></sequence></waveclip></wavetrack></project>`], `${title}.aup`, { type: 'application/x-audacity-project' });
	const bytes = new ArrayBuffer(24 + samples.length * 4);
	const view = new DataView(bytes);
	for (const [index, value] of [0x2e736e64, 24, samples.length * 4, 6, 48_000, 1].entries()) view.setUint32(index * 4, value);
	for (const [index, sample] of samples.entries()) view.setFloat32(24 + index * 4, sample);
	return { project, block: new File([bytes], blockName), title, samples };
}
