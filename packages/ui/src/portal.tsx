'use client';

import { createContext, useContext, type RefObject } from 'react';

/**
 * Where floating popups (menus, popovers, selects) mount. An open native modal
 * makes the rest of the page inert, so inside a modal they mount into its
 * `<dialog>`; elsewhere they mount into the document body.
 */
export const PopupContainerContext = createContext<RefObject<HTMLElement | null> | null>(null);

export function usePopupContainer() {
  return useContext(PopupContainerContext) ?? undefined;
}

/** Marks a popup's portal so a modal can tell a press inside a popup from one on its backdrop. */
export const POPUP_PORTAL_ATTRIBUTE = 'data-popup-portal';

export type PopupSide = 'top' | 'bottom' | 'left' | 'right';
export type PopupAlign = 'start' | 'center' | 'end';
export type PopupPlacement = PopupSide | `${PopupSide} ${Exclude<PopupAlign, 'center'>}`;

export function placementProps(placement: PopupPlacement, gap = 6) {
  const [side, align = 'center'] = placement.split(' ') as [PopupSide, PopupAlign | undefined];
  return { side, align, sideOffset: gap };
}

/**
 * Floating glass: a frosted pane that grows from its trigger. Base UI sets
 * `--transform-origin` and the starting/ending data attributes.
 */
export const popupMotion =
  'origin-(--transform-origin) transition-[opacity,scale,translate,filter] duration-base ease-spring data-[starting-style]:scale-95 data-[starting-style]:opacity-0 data-[starting-style]:blur-[2px] data-[ending-style]:scale-95 data-[ending-style]:opacity-0 data-[ending-style]:duration-fast data-[ending-style]:ease-standard';
