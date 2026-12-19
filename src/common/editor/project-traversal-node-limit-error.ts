/* SPDX-License-Identifier: AGPL-3.0-only */

/** A document can be otherwise valid while its optional data exceeds the traversal budget. */
export class ProjectTraversalNodeLimitError extends RangeError {}
