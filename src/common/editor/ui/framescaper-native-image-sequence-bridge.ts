/* SPDX-License-Identifier: AGPL-3.0-only */

/** Optional pathless image-sequence methods exposed by an authenticated desktop bridge. */
export interface FramescaperNativeImageSequenceDecodeClaim {
	readonly claimId: string;
	readonly sourceId: string;
	readonly byteLength: number;
	readonly sha256: string;
	readonly frameCount: number;
	readonly width: number;
	readonly height: number;
	readonly frameRate: { readonly num: number; readonly den: number };
}

export interface FramescaperNativeImageSequenceBridge {
	selectImageSequence?(): Promise<{
		readonly selectionId: string;
		readonly files: readonly {
			readonly fileId: string;
			readonly name: string;
			readonly byteLength: number;
		}[];
	} | null>;
	readImageSequenceFile?(request: {
		readonly selectionId: string;
		readonly fileId: string;
		readonly offset: number;
		readonly length: number;
	}): Promise<Uint8Array>;
	releaseImageSequence?(request: { readonly selectionId: string }): Promise<boolean>;
	imageSequenceImport?(request: unknown): Promise<unknown>;
	writeImageSequenceImportChunk?(request: {
		readonly transactionId: string;
		readonly asset: 'pack' | 'inventory';
		readonly offset: number;
		readonly bytes: Uint8Array;
	}): Promise<unknown>;
	readImageSequenceImportBody?(request: {
		readonly transactionId: string;
		readonly asset: 'pack' | 'inventory';
		readonly offset: number;
		readonly length: number;
	}): Promise<Uint8Array>;
	decodeImageSequenceSource?(request: {
		readonly requestId: string;
		readonly projectId: string;
		readonly projectRevision: number;
		readonly sourceId: string;
	}): Promise<Readonly<FramescaperNativeImageSequenceDecodeClaim>>;
	cancelImageSequenceDecode?(request: { readonly requestId: string }): Promise<boolean>;
	readImageSequenceDecode?(request: {
		readonly claimId: string;
		readonly offset: number;
		readonly length: number;
	}): Promise<Uint8Array>;
	releaseImageSequenceDecode?(request: { readonly claimId: string }): Promise<boolean>;
}
