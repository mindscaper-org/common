/* SPDX-License-Identifier: AGPL-3.0-only */
import { createContext, useContext, useEffect, useMemo, useSyncExternalStore, type ReactNode } from 'react';
import { ThemeProvider } from '@soundscaper/design-system/ThemeProvider';
import { normalizeSkin, type SkinId } from '../../skin-preferences.ts';
import { createSkinPreview } from '../../controller/preferences/skin-preview.ts';
import { resolveSkinTheme, type SkinMode } from './skin-themes.ts';

interface SkinController {
	subscribe: (listener: () => void) => () => void;
	getSnapshot: () => { preferences?: { appearance?: { skin?: unknown; theme?: string } } };
}
const emptySnapshot: ReturnType<SkinController['getSnapshot']> = {};
const noSnapshot = () => emptySnapshot;
const noSubscribe = () => () => undefined;
const noPreview = () => null;
interface SkinContextValue {
	skin: SkinId;
	mode: SkinMode;
	preview: SkinId | null;
	end: () => void;
	adopt: (skin: SkinId, persist: (skin: SkinId) => unknown) => Promise<void>;
}
const SkinContext = createContext<SkinContextValue>({
	skin: 'default', mode: 'light', preview: null,
	end: () => undefined,
	adopt: async (skin, persist) => { await persist(skin); },
});
export const useEditorSkin = () => useContext(SkinContext);

export function EditorSkinProvider({ controller, mode, children }: {
	controller?: SkinController;
	mode: SkinMode;
	children: ReactNode;
}) {
	const snapshot = useSyncExternalStore(controller?.subscribe ?? noSubscribe, controller?.getSnapshot ?? noSnapshot, noSnapshot);
	const appearance = snapshot.preferences?.appearance;
	const runtime = useMemo(() => createSkinPreview(controller && typeof window !== 'undefined' ? window : undefined), [controller]);
	const preview = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot, noPreview);
	const skin = preview ?? normalizeSkin(appearance?.skin);
	const theme = resolveSkinTheme(skin, mode);
	const value = useMemo(() => ({ skin, mode, preview, end: runtime.end, adopt: runtime.adopt }), [skin, mode, preview, runtime]);
	useEffect(() => {
		if (!controller) return;
		const body = document.body;
		const previous = body.dataset.editorSkin;
		body.dataset.editorSkin = skin;
		return () => {
			if (previous === undefined) delete body.dataset.editorSkin;
			else body.dataset.editorSkin = previous;
		};
	}, [controller, skin]);
	useEffect(() => {
		if (!controller || skin !== 'high-contrast') return;
		const { style } = document.body;
		const colors = {
			'--editor-tooltip-bg': theme.overlay.tooltip,
			'--editor-tooltip-text': theme.overlay.tooltipText,
			'--editor-tooltip-border': theme.border.default,
		};
		const previous = Object.keys(colors).map((name) => [name, style.getPropertyValue(name)] as const);
		for (const [name, color] of Object.entries(colors)) style.setProperty(name, color);
		return () => {
			for (const [name, color] of previous) style.setProperty(name, color);
		};
	}, [controller, skin, theme]);
	return <SkinContext.Provider value={value}>
		<ThemeProvider theme={theme}>{children}</ThemeProvider>
	</SkinContext.Provider>;
}
