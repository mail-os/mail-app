import type {
  DesktopInterfacePrefs,
  DesktopInterfaceStyle,
  DesktopPaneMaterial,
  DesktopPointerSpot,
  DesktopTabIconColor,
  DesktopToolbarBehavior,
  DesktopToolbarLayout,
} from '@stacksjs/stx/native/desktop'
import {
  createDesktopInterface,
  createDesktopToolbarController,
  DESKTOP_INTERFACE_STYLE_OPTIONS,
  DESKTOP_PANE_MATERIAL_OPTIONS,
  DESKTOP_TAB_ICON_COLOR_OPTIONS,
  DESKTOP_TOOLBAR_BEHAVIOR_OPTIONS,
  DESKTOP_TOOLBAR_LAYOUT_OPTIONS,
  DESKTOP_TOOLBAR_SIZE,
  desktopInterfaceCommand,
  desktopInterfaceMenu,
  desktopPaneInsets,
  desktopPointerZone,
  desktopPopoverPosition,
  desktopTabIconMode,
  desktopToolbarStyle,
  dressDesktopTheme,
  isHorizontalToolbar,
  parseDesktopInterface,
} from '@stacksjs/stx/native/desktop'
import { notifyOtherWindows, readCraftStorage, writeCraftStorage } from '../desktop-sync'
import { selectedSidebarPosition, selectSidebarPosition } from './appearance'

export type {
  DesktopInterfacePrefs as InterfacePrefs,
  DesktopInterfaceStyle as InterfaceStyle,
  DesktopPaneMaterial as PaneMaterial,
  DesktopPointerSpot as PointerSpot,
  DesktopTabIconColor as TabIconColor,
  DesktopToolbarBehavior as ToolbarBehavior,
  DesktopToolbarLayout as ToolbarLayout,
}

export const LAYOUT_OPTIONS = DESKTOP_TOOLBAR_LAYOUT_OPTIONS
export const BEHAVIOR_OPTIONS = DESKTOP_TOOLBAR_BEHAVIOR_OPTIONS
export const STYLE_OPTIONS = DESKTOP_INTERFACE_STYLE_OPTIONS
export const PANE_OPTIONS = DESKTOP_PANE_MATERIAL_OPTIONS
export const ICON_COLOR_OPTIONS = DESKTOP_TAB_ICON_COLOR_OPTIONS
export const TOOLBAR_SIZE = DESKTOP_TOOLBAR_SIZE

const desktopInterface = createDesktopInterface({
  storagePrefix: 'mail',
  readStorage: readCraftStorage,
  writeStorage: writeCraftStorage,
  notifyOtherWindows,
  sidebarPosition: {
    selected: selectedSidebarPosition,
    select: selectSidebarPosition,
  },
})

export const INTERFACE_MESSAGE = desktopInterface.messageType
export const loadInterfacePrefs = desktopInterface.load
export const saveInterfacePrefs = desktopInterface.save
export const interfacePrefsFromMessage = desktopInterface.fromMessage
export const parseInterfacePrefs = parseDesktopInterface
export const viewMenuItems = desktopInterfaceMenu
export const interfaceCommand = desktopInterfaceCommand
export const isHorizontal = isHorizontalToolbar
export const pointerZone = desktopPointerZone
export const paneInsets = desktopPaneInsets
export const toolbarStyle = desktopToolbarStyle
export const popoverPosition = desktopPopoverPosition
export const tabIconMode = desktopTabIconMode
export const dressTheme = dressDesktopTheme
export const createToolbarController = createDesktopToolbarController
