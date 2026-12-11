/* SPDX-License-Identifier: AGPL-3.0-only */

import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PRODUCT_IDS } from '../src/common/product-identities.js';
import { prepareRepositoryModulePlans, type RepositoryModulePlan } from './lib/check-module-repository.ts';
import { distributeQualityPlan } from './lib/quality-distributed-plan.ts';

export function repositoryProductPlan(root: string, product: string): RepositoryModulePlan {
	if (!PRODUCT_IDS.includes(product)) throw new Error(`Unknown repository product: ${product}`);
	const collect = prepareRepositoryModulePlans(root);
	const inventory = collect({ full: true });
	let plan: RepositoryModulePlan | undefined;
	collect({ full: true, receiveInventory(policy, suites) {
		plan = distributeQualityPlan(inventory, policy, suites).get(product);
	} });
	if (!plan) throw new Error(`No Quality tests for ${product}.`);
	return {
		...plan,
		productGate: true,
		...(product === 'soundscaper' ? {
			products: [product],
			browserTests: plan.browserTests.filter(file => !/^tests\/browser\/(?:framescaper|lightscaper|motionscaper)-/u.test(file)),
		} : {}),
	};
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
	const product = process.argv[2] ?? '';
	const root = resolve(import.meta.dirname, '..');
	const plan = repositoryProductPlan(root, product);
	const directory = resolve(root, '.wrangler/quality-plans');
	mkdirSync(directory, { recursive: true });
	writeFileSync(resolve(directory, `${product}.json`), JSON.stringify(plan) + '\n');
	if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY,
		`- **${product}** at \`${plan.revision}\`\n  ${plan.nodeTests.length} Node files, ${plan.browserTests.length} browser specs.\n`);
}
