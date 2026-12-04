import { callWorkletCallback, useWorkletCallback } from '@rific/core'
import { ReactNode, useEffect, useRef, useState } from 'react'
import { LayoutChangeEvent, Platform, StyleProp, StyleSheet, View, ViewStyle } from 'react-native'
import { Gesture, GestureDetector } from 'react-native-gesture-handler'
import { useTheme } from 'react-native-paper'
import Animated, { SharedValue, useAnimatedStyle, useSharedValue, withSpring, withTiming } from 'react-native-reanimated'
import { scheduleOnRN } from 'react-native-worklets'

import { getDrawerConfig } from './DrawerConfig'
import { type DrawerDimension, type DrawerSide, getOpenDirection, getPeekOffset, isVerticalSide } from './geometry'
import { useDrawerSize } from './useDrawerSize'

// stiffness raised from 300 (was ~400-450ms to visually settle): at this damping the system is
// already overdamped (zeta = damping / (2*sqrt(stiffness)) >= 1), and Reanimated's spring stepper
// only uses `stiffness` (via omega0 = sqrt(stiffness/mass)) to drive the trajectory once zeta>=1;
// `damping` past the critical value (2*sqrt(stiffness)) only picks which internal branch runs, it
// doesn't slow the motion further. damping raised alongside it to stay at that critical value
// (2*sqrt(500) ≈ 44.7) rather than drift further overdamped, which would eat back some of the
// speedup. restDisplacementThreshold/restSpeedThreshold widened from Reanimated's defaults
// (0.01px / 2px/s): a threshold that tight makes the animation's own "finished" signal (which
// fires onOpened/onClosed below) lag well behind the point it's already visually indistinguishable
// from settled.
const SPRING = { damping: 45, stiffness: 500, overshootClamping: true, restDisplacementThreshold: 0.5, restSpeedThreshold: 10 }
const VELOCITY_THRESHOLD = 500

// @rific/auto-paper is an optional peer, configured via configureDrawer()/<DrawerProvider>.
// When absent, the panel falls back to a solid fill.

// useBlur is a hook and must be called unconditionally on every render (rules of hooks); this
// fallback stands in when auto-paper isn't configured, so a per-render branch isn't needed.
const useBlurFallback = (override?: boolean) => override ?? false

const noop = () => {}

export type DrawerPanelShadow = {
  blurRadius?: number
  color?: string
  // Magnitude only, in px - always positive, regardless of `side`. The actual signed offset
  // (which way the shadow falls) is derived from `side` internally, the same way DrawerEdgeSwipe
  // derives its own opening direction from it: a consumer supplying the wrong sign for a
  // right/bottom-anchored panel (an easy mistake - see this prop's own top-level doc comment) is
  // exactly the bug this exists to make impossible.
  distance?: number
  // Android's own native shadow system, alongside (not instead of) the boxShadow above - the two
  // aren't redundant: boxShadow is what actually paints on iOS/web, and while the New
  // Architecture's Fabric renderer does translate boxShadow to a real shadow on Android too,
  // elevation is the longer-established, better-tested path there and worth keeping as a belt-
  // and-suspenders fallback rather than trusting boxShadow alone on every Android/RN version this
  // could run on. Defaults to blurRadius itself - the same plain magnitude-to-elevation
  // correspondence a consumer would otherwise hand-roll (this mirrors what this repo's own past
  // panelContent styles, now replaced by this prop, always did: elevation set to the same number
  // as blurRadius). Rendered on the SAME view panelShadowVisibilityStyle animates the opacity of,
  // so it fades in/out right along with the boxShadow rather than needing its own logic.
  elevation?: number
}

export type DrawerProps = {
  // Peak backdrop opacity once fully open (scaled down as the panel slides toward closed, same as
  // before): 0 renders no dimming at all, letting whatever's behind the panel stay fully visible.
  // Independent of blockingBackdrop: a panel can stay undimmed and still block touches, or vice versa.
  backdropOpacity?: number
  // Backdrop still dims/blurs identically either way; this only controls whether it intercepts
  // touches. false lets siblings behind/around the panel stay reachable while open.
  blockingBackdrop?: boolean
  blur?: boolean
  // Renders edge-to-edge behind the status bar/notch/home indicator, deliberately: pad your own
  // content with useSafeAreaInsets() (or a safe-area-aware header like @rific/scroll-view's) rather
  // than have this component impose a strategy that might double up with one you're already using.
  children?: ReactNode
  // When true, the panel sizes itself to its content's natural size along the main axis instead of
  // the fixed height/width below, and animates smoothly as that natural size changes. height/width
  // remain the pre-measurement placeholder (used until the first layout is measured).
  contentSize?: boolean
  // Renders a drag handle that can be swiped to close the panel, independent of the backdrop. The
  // handle floats just outside the panel's own bounds (over the backdrop, past the panel's
  // content-facing edge) rather than claiming space inside it.
  dismissible?: boolean
  // Shrinks the basis a *percentage* height/width/maxHeight/maxWidth resolves against, so `'100%'`
  // fills exactly up to `edgeInset` px short of the screen's edge instead of reaching it - e.g.
  // `edgeInset={insets.top}` on a `bottom` sheet with `maxHeight: '100%'` stops it just short of the
  // status bar/notch, rather than sliding behind it. The geometry-clamp alternative to padding
  // `content` away from a safe-area inset (see the README's Safe area section): the panel itself
  // never reaches the inset, so there's nothing inside `content` to compensate for - don't combine
  // the two for the same edge, or the inset ends up applied twice. Has no effect on a plain px
  // number: that's taken as the exact size you asked for, same as always, letting you opt back out
  // of the inset for a specific drawer by passing a literal value instead of a percentage. Defaults
  // to 0 (no effect, today's behavior).
  edgeInset?: number
  height?: DrawerDimension
  // Caps how far a drag on the handle can expand the panel past `height`, turning it into an
  // expandable sheet: `open` still rests at `height`, with the remainder revealed by dragging the
  // handle further open, up to this size (a bottom sheet opening to `height="50%"`,
  // `maxHeight="100%"` rests at half the screen but can be pulled open the rest of the way).
  // Defaults to `height` itself (no expansion). Percentage strings resolve against the window
  // height, same as `height`. No effect when `contentSize` is true, whose box size already tracks
  // content instead.
  maxHeight?: DrawerDimension
  // The maxWidth mirror of maxHeight, for `left`/`right` drawers.
  maxWidth?: DrawerDimension
  onClose: () => void
  // Called when a drag on the handle commits open from the resting peek (see `peek`), the open-side
  // mirror of onClose: the parent owns `open`, so it's the one that flips it. Only a panel with a peek
  // can be dragged open by its handle; without one the handle is out of reach while closed. Omit it
  // and a drag up from the peek just springs back.
  onOpen?: () => void
  // Fires once the close animation actually finishes settling at closedOffset, not when `open`
  // merely flips to false, which happens the instant something asks to close, well before the panel
  // has visually finished sliding away. Lets a parent (e.g. DrawerInstanceProvider's isVisible) track "still
  // on screen, mid-outro" as distinct from "asked to close," for anything that needs to stay above
  // the panel for the full duration it's visible rather than disappearing the moment closing starts.
  onClosed?: () => void
  // Fires whenever the content wrapper's natural size is (re)measured: lets a parent (e.g.
  // DrawerInstanceProvider) mirror the live size for its own math (DrawerEdgeSwipe's commit threshold).
  onMeasure?: (size: number) => void
  // Fires once the open animation actually finishes settling at 0, the open-direction mirror of
  // onClosed above. Not consumed internally by DrawerInstanceProvider (isVisible only needs the outro side),
  // but useful for anything that should wait until the panel has visually finished sliding in, e.g.
  // autofocusing a field inside `content` only once it's actually on screen.
  onOpened?: () => void
  open: boolean
  // Off by default (this is a real, paid render - an extra always-mounted Animated.View - not
  // free to opt every consumer into). true uses sensible defaults (2px distance, 8px blur, 30%
  // black); pass a DrawerPanelShadow to override any of those. Opacity fades in/out together with
  // the handle strip's own pill (both driven by the same visibleSize), rather than being either
  // permanently on or permanently off: a plain static shadow on the panel bleeds past its own
  // blurRadius even while `open` is false and the panel is translated fully off-screen, since a
  // closed panel sits exactly flush against the screen edge (translateOffset === closedOffset) -
  // shadow rendering doesn't know or care that its box is off-screen, so a few px of blur reads as
  // a permanent, unwanted line along that edge, closed or not.
  panelShadow?: boolean | DrawerPanelShadow
  // How much of the panel, in px, stays on screen while closed: a resting peek, like a maps app's
  // bottom sheet showing a summary bar until it's pulled up. 0 (the default) closes it fully off
  // screen, as always. While peeking there's no dimming and the backdrop never catches a touch, so
  // whatever's behind the panel stays usable; the peeking part of `children` (the edge nearest the
  // open side: a bottom sheet's top) takes touches as usual, so a summary there can call the
  // parent's own open on a tap. The handle stays live at the peek: dragging it open past a third of
  // the way commits and calls onOpen, and closing (onClose, the backdrop, the handle) comes back to
  // the peek rather than off screen.
  peek?: number
  // With `pressToToggle`, how much of an open panel, in px from the edge nearest the open side (a bottom
  // sheet's top), a press closes it from. Defaults to `peek`, the part that peeks at rest. Set it when
  // `peek` takes in more than what should close the panel: a peek padded for the home indicator covers,
  // once open, the top of whatever sits under the summary (a field, a button). 0 leaves only the handle.
  peekPressSize?: number
  // A press toggles the panel, as well as a drag: on the handle it opens a peeking panel or closes an
  // open one, on a peeking panel it opens it, and on an open panel's peek (`peekPressSize`) it closes it.
  // Opening calls onOpen and closing onClose, the same as a drag that commits. A drag still drags: a
  // finger that moves 10px before it lifts is a drag, not a press. Off by default. A press anywhere on
  // the peek is the panel's, so keep buttons out of it. Without a peek, only the handle's press works,
  // closing the panel. On the web the pointer shows over the handle and a peeking panel; on an open one
  // the content's peek should set its own (`cursor: 'pointer'`), as the drawer has no view over just it.
  pressToToggle?: boolean
  side?: DrawerSide
  // Whether the handle strip's own visual pill graphic draws, independent of `dismissible`, which
  // controls the strip (and its drag-to-dismiss gesture) as a whole. false keeps the strip's hit area
  // (and the gesture attached to it) exactly as before; only the pill itself stops rendering. There's
  // no way to hide the strip's *gesture* while keeping the pill visible: an invisible-but-still-
  // grabbable strip would be a hidden trap for stray touches, not a real use case.
  showHandle?: boolean
  translateOffset?: SharedValue<number>
  width?: DrawerDimension
  // Stacking tier for this panel's backdrop/panel/handle, for apps that may have more than one Drawer
  // open at once (e.g. two separate createDrawer() instances). Plain View z-index ties break on
  // render/mount order, which for nested DrawerInstanceProviders is fixed by however they happen to be
  // declared/nested, not necessarily the order that makes sense on screen. The backdrop uses this
  // value directly; the panel and its drag handle use zIndex + 1 / + 2, preserving their relative
  // order within the panel itself. Give a simultaneously-open drawer that should stack on top a
  // higher value than the one(s) underneath it.
  zIndex?: number
}

export const Drawer = ({ backdropOpacity = 0.45, blockingBackdrop = true, blur, children, contentSize = false, dismissible = true, edgeInset = 0, height = 300, maxHeight, maxWidth, onClose, onClosed, onMeasure, onOpen, onOpened, open, panelShadow, peek = 0, peekPressSize, pressToToggle = false, side = 'left', showHandle = true, translateOffset: externalTranslateOffset, width = 300, zIndex = 50 }: DrawerProps) => {
  const { colors } = useTheme()
  // Worklets below never get onClose itself: react-native-worklets holds a runOnJS target natively for as long as
  // the worklet lives, which pinned the whole drawer. They call the module-level callWorkletCallback by key.
  const closeKey = useWorkletCallback(onClose)
  const openKey = useWorkletCallback(onOpen ?? noop)
  const vertical = isVerticalSide(side)
  const openDirection = getOpenDirection(side)
  const closeDirection = -openDirection as 1 | -1
  const resolvedPanelShadow = panelShadow === true ? {} : panelShadow || null
  const panelShadowDistance = resolvedPanelShadow?.distance ?? 2
  const panelShadowBlurRadius = resolvedPanelShadow?.blurRadius ?? 8
  const panelShadowColor = resolvedPanelShadow?.color ?? 'rgba(0, 0, 0, 0.3)'
  const panelShadowElevation = resolvedPanelShadow?.elevation ?? panelShadowBlurRadius
  // Same sign convention as the "opens toward" direction below (openDirection: 1 for left/top, -1
  // for right/bottom): a panel's shadow always falls AWAY from the panel, onto whatever content
  // sits on its open side - which is exactly the side its own drag-to-open motion points toward.
  const panelShadowMagnitude = panelShadowDistance * openDirection
  const panelShadowStyle: ViewStyle = { boxShadow: [{ offsetX: vertical ? 0 : panelShadowMagnitude, offsetY: vertical ? panelShadowMagnitude : 0, blurRadius: panelShadowBlurRadius, color: panelShadowColor }], elevation: panelShadowElevation }

  const [measuredSize, setMeasuredSize] = useState<number | null>(null)
  // Tracks the last value actually committed to measuredSize, rounded - see handleLayout below for
  // why the comparison has to happen against this rather than just re-deriving it from measuredSize
  // itself on every call.
  const lastMeasuredRef = useRef<number | null>(null)
  // contentSize measures its own box from natural content size, so it has no separate rest-vs-max
  // concept: maxHeight/maxWidth (the drag-to-expand ceiling) only apply in the fixed-size path.
  // height/width remain the pre-measurement placeholder until the first layout, same as before.
  const sizeInput = contentSize ? (measuredSize ?? (vertical ? height : width)) : vertical ? height : width
  const maxSizeInput = contentSize ? undefined : vertical ? maxHeight : maxWidth
  const { closedOffset, effectiveSize, maxEffectiveSize, restOffset } = useDrawerSize(side, sizeInput, maxSizeInput, edgeInset)
  // Where the panel rests while closed: closedOffset itself without a peek, otherwise `peek` px short
  // of it. Every "closed" below means this.
  const peekOffset = getPeekOffset(side, maxEffectiveSize, peek)
  const peeks = peekOffset !== closedOffset

  const internalTranslateOffset = useSharedValue(peekOffset)
  const translateOffset = externalTranslateOffset ?? internalTranslateOffset
  const { autoPaper } = getDrawerConfig()
  const resolvedBlur = (autoPaper?.useBlur ?? useBlurFallback)(blur)

  // The container's own animated size, eased toward effectiveSize whenever it changes (content-driven
  // sizing only). Kept as a shared value (like translateOffset) rather than driven inline inside
  // useAnimatedStyle, so it only restarts its transition when effectiveSize actually changes.
  const animatedSize = useSharedValue(effectiveSize)

  // The `open` the effect below last ran for, so it can tell a real open/close (which springs) from
  // the geometry changing under a closed panel (which jumps, see below). null until the first run,
  // so mounting counts as a change and springs exactly as before.
  const lastOpenRef = useRef<boolean | null>(null)

  // react-hooks/immutability misreads the translateOffset.value writes here (a Reanimated
  // SharedValue, not a prop reassignment) once this effect also writes lastOpenRef.
  // eslint-disable-next-line react-hooks/immutability
  useEffect(() => {
    const openChanged = lastOpenRef.current !== open
    lastOpenRef.current = open
    if (open) {
      // Rests at restOffset (== 0, fully expanded, when there's no maxHeight/maxWidth - identical
      // to before), not always 0: an expandable sheet opens to its rest size, not its max size.
      translateOffset.value = withSpring(restOffset, SPRING, (finished) => {
        if (finished && onOpened) scheduleOnRN(onOpened)
      })
      return
    }
    if (!openChanged) {
      // Still closed, but its resting offset moved (the window resized, or contentSize re-measured): jump
      // to it rather than spring. The panel's box takes its new size at once, so springing a grown
      // panel out from its old, smaller offset left the difference peeking in past the screen edge
      // for the whole spring (15px of a closed window-wide drawer when the window went 360 to 375).
      // A jump also cancels a close spring still in flight, whose callback then reports unfinished,
      // so onClosed is called here instead (a resize while settled closed re-fired it before too).
      translateOffset.value = peekOffset
      onClosed?.()
      return
    }
    translateOffset.value = withSpring(peekOffset, SPRING, (finished) => {
      if (finished && onClosed) scheduleOnRN(onClosed)
    })
    // onOpened/onClosed deliberately excluded: both are plain closures (DrawerInstanceProvider passes a
    // fresh function every render), and including them would restart this spring from its current
    // position every time the parent re-renders for any unrelated reason.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, peekOffset, restOffset, translateOffset])

  useEffect(() => {
    if (contentSize) {
      animatedSize.value = withTiming(effectiveSize)
    }
  }, [contentSize, effectiveSize, animatedSize])

  const drawerStyle = useAnimatedStyle(() => ({ transform: [vertical ? { translateY: translateOffset.value } : { translateX: translateOffset.value }] }))
  // Denominator is maxEffectiveSize, not effectiveSize/rest: dims proportionally to how much of the
  // panel's full (possibly-expanded) size is currently covering the screen, not just its rest size -
  // otherwise a still-collapsing expandable sheet would hit full backdropOpacity well before it's
  // actually fully open. Reduces to today's exact behavior when there's no maxHeight/maxWidth, since
  // maxEffectiveSize === effectiveSize then.
  // Guarded against a 0 denominator: with a percentage height/width, maxEffectiveSize is briefly 0
  // on web before the window's real size is measured (e.g. during SSR/hydration), which would
  // otherwise divide 0/0 into NaN and crash react-native-web's style layer. Falls back to fully
  // transparent, matching "closed," since a not-yet-sized panel isn't meaningfully open yet either.
  // With a peek, dimming starts from it rather than from fully closed: a resting peek isn't the panel
  // opening, so it leaves what's behind it undimmed (peek is 0 otherwise, which is the formula as it
  // always was).
  const backdropStyle = useAnimatedStyle(() => {
    const dimmingRange = maxEffectiveSize - peek
    if (dimmingRange <= 0) return { opacity: 0 }
    const visibleSize = maxEffectiveSize - Math.abs(translateOffset.value)
    return { opacity: Math.min(1, Math.max(0, (visibleSize - peek) / dimmingRange)) * backdropOpacity }
  })
  const animatedSizeStyle = useAnimatedStyle(() => (vertical ? { height: animatedSize.value } : { width: animatedSize.value }))
  // 'box-none' (not 'auto'): this wrapper is just a positioning shell around the dimming tint and
  // the actual tap-catching view below - on react-native-web, an ancestor's own explicit zIndex
  // wins hit-testing over a plain-DOM-order sibling's lower-tier descendants (the panel lives inside
  // panelClip, which now carries the panel's tier itself - see its comment), so this wrapper being 'auto' made
  // its own full-screen box outrank the panel for every click anywhere on screen, even where the
  // panel visually covers it - a tap on real panel content (e.g. a settings toggle) would land on
  // this inert wrapper instead and silently do nothing. 'box-none' keeps the wrapper itself out of
  // hit-testing while still letting its own children (the tap-catcher below) receive touches within
  // their own (now-shrunk, see backdropTapAreaStyle) bounds - exactly the "auto" behavior this was
  // meant to have, minus the container falsely claiming space it doesn't actually own.
  //
  //
  // Passed as the pointerEvents PROP, not inside style. On react-native-web a style
  // `pointerEvents: 'box-none'` is written inline as a plain CSS `pointer-events: none`, with nothing
  // switching the children back on - and Animated.View flattens styles to inline, so even a
  // StyleSheet one ends up that way. The tap-catcher below inherited `none`, so a tap beside an open
  // drawer fell straight through to the screen under it. The prop becomes RNW's box-none class,
  // which does re-enable the children; it's how the tint and panelClip already set theirs.
  const backdropPointerEvents = open && blockingBackdrop ? 'box-none' : 'none'
  // react-native-gesture-handler's web backend resolves a Gesture.Tap's hit region from this
  // view's own measured bounds, not from real DOM occlusion/z-index the way native UIKit/Android
  // hit-testing does - so on web, a tap landing anywhere on the (opaque, higher-zIndex) panel on
  // top of this backdrop was still satisfying the backdrop's OWN Tap gesture underneath it,
  // closing the drawer out from under a perfectly normal tap on its content (e.g. a toggle inside
  // a settings panel). Native is unaffected (its real view hierarchy already occludes correctly),
  // but shrinking this view's own bounds to exclude the panel's footprint is correct on every
  // platform regardless - that region was always hidden behind the opaque panel anyway, so this
  // changes nothing observable, it just stops the gesture from being reachable there at all.
  const backdropTapAreaStyle: ViewStyle = side === 'left' ? { left: maxEffectiveSize } : side === 'right' ? { right: maxEffectiveSize } : side === 'top' ? { top: maxEffectiveSize } : { bottom: maxEffectiveSize }

  const positionStyle = side === 'left' ? styles.anchorLeft : side === 'right' ? styles.anchorRight : side === 'top' ? styles.anchorTop : styles.anchorBottom
  // maxEffectiveSize, not the raw height/width prop: the box must be big enough to show the panel
  // fully expanded, even though it usually only shows effectiveSize px of that at rest.
  const sizeStyle = vertical ? { height: maxEffectiveSize } : { width: maxEffectiveSize }

  // Rounded (not the raw sub-pixel float layout reports) and short-circuited against the last value
  // actually committed: an animated ancestor (animatedSizeStyle below, mid-withTiming) can cause
  // Yoga to re-measure this supposedly content-unconstrained wrapper on every frame it's still
  // moving, and floating-point noise between passes (e.g. 283.3333740234375 vs 283.33331298828125 -
  // the same logical height, off by ~1/16000th of a pixel) is "different" by strict equality. Left
  // unguarded, that noise commits a "new" measuredSize every frame, which restarts the very
  // withTiming animation that's causing the re-measurement in the first place - a self-sustaining
  // loop that never lets the height settle, seen as a stutter rather than a single smooth resize.
  // Comparing against a ref (not measuredSize itself) matters here: measuredSize is the state that's
  // deliberately being skipped on a no-op call, so re-deriving the comparison from it would still
  // see the same (unchanged) value next time regardless - the ref is what actually remembers what
  // was last committed.
  //
  // A change under a point is skipped too, measured raw against the raw size last committed, since
  // rounding alone splits a pixel that straddles a half point. Android snaps layout to whole pixels by
  // absolute position, so as the panel resizes its content's top lands a fraction of a pixel lower or
  // higher and the content comes back a pixel taller or shorter; HowBig's sheet flipped between 542 and
  // 543 px (206.48 and 206.86 points at 2.625 per point, which round to 206 and 207), each flip resized
  // the panel, and the panel never stopped animating: a busy UI thread with nothing touched (seen on an
  // LG Stylo 6, 2026-12-02).
  const handleLayout = (event: LayoutChangeEvent) => {
    const raw = vertical ? event.nativeEvent.layout.height : event.nativeEvent.layout.width
    if (lastMeasuredRef.current !== null && Math.abs(raw - lastMeasuredRef.current) < 1) return
    lastMeasuredRef.current = raw
    const measured = Math.round(raw)
    setMeasuredSize(measured)
    onMeasure?.(measured)
  }

  // contentSize=false: the inner wrapper fills the outer's fixed bounds exactly as before (untouched
  // path). contentSize=true: the background and the content-measuring wrapper have to be two separate
  // views. The wrapper must render at its OWN natural size, unconstrained by the outer's (animated)
  // bounds: using absoluteFill on it would stretch it to match the outer, making onLayout report the
  // container's current size back to itself instead of the content's true size. But the outer's clip
  // window only catches up to a new size gradually (see the animatedSize effect above), so on any
  // frame where content is smaller than the still-large outer, a background sized to CONTENT instead
  // of the outer leaves a gap below it: whatever's behind the drawer shows through until the outer
  // finishes shrinking. So the background is its own absoluteFill sibling, always exactly the outer's
  // current (possibly mid-animation) size, and only the wrapper is sized/measured naturally, the same
  // structure as a CSS accordion expand/collapse either way.
  const fillStyle: StyleProp<ViewStyle> = StyleSheet.absoluteFill

  // The overflow for both boxes here that exist only to clip (panelClip, and contentSize's clip
  // wrapper below): 'clip' on web, 'hidden' on native. A web overflow:hidden box is still a scroll
  // container: it hides the scrollbar, but scrollIntoView, focus and find-in-page can all still
  // scroll it, and nothing ever scrolls it back. A full-window panel always leaves panelClip 28px of
  // hidden overflow (the handle strip hangs HANDLE_STRIP_THICKNESS past the panel's far edge,
  // off-screen), so a single centered scrollIntoView on a button inside the panel (browser
  // automation clicking it, for one) scrolled panelClip by those 28px: the open panel sat 28px off
  // its edge, its content cut off, with the screen underneath showing through on the far side.
  // 'clip' paints the same clip but isn't a scroll container, so nothing can scroll it. Native views
  // clip without ever scrolling, so 'hidden' (the only clip RN's own types allow, hence the cast)
  // stays there. The value is computed directly, not left undefined on native: a later undefined
  // overflow in a style array overrides an earlier 'hidden' once flattened.
  const clipOverflowStyle = { overflow: Platform.OS === 'web' ? 'clip' : 'hidden' } as ViewStyle

  const fill =
    resolvedBlur && autoPaper ? (
      contentSize ? (
        <>
          <autoPaper.BlurView style={fillStyle} />
          <View onLayout={handleLayout}>{children}</View>
        </>
      ) : (
        <autoPaper.BlurView style={fillStyle}>{children}</autoPaper.BlurView>
      )
    ) : contentSize ? (
      <>
        <View style={[fillStyle, { backgroundColor: colors.surface }]} />
        <View onLayout={handleLayout}>{children}</View>
      </>
    ) : (
      <View style={[fillStyle, { backgroundColor: colors.surface }]}>{children}</View>
    )
  // contentSize's measuring wrapper above is deliberately given no style of its own (see the
  // comment above `fillStyle`): it must report ITS OWN natural size, which only works if `children`
  // itself has an intrinsic height Yoga can compute directly from its subtree - e.g. plain
  // Views/Text/FABs, including a `flexWrap: 'wrap'` row like FabRow. A `ScrollView` breaks this: on
  // native, ScrollView's outer box does NOT size itself to its content the way a plain View does -
  // it needs a bounded height from an ANCESTOR instead (see ScrollView's own docs) - so measuring
  // one via onLayout here reports some small, real-but-wrong box height (whatever Yoga happens to
  // resolve it to absent an explicit bound) rather than the content's true extent, and clips
  // anything beyond that. contentSize's `children` must render its own natural-height content
  // directly (no ScrollView) for this measurement to be meaningful.

  // Deliberately NOT clipped (no overflow: hidden here, unlike the contentSize clip wrapper below):
  // the handle strip is a child of this view, positioned outside its bounds (see
  // handleStripEdgeStyle), and must not be cut off by it.
  // No explicit StyleProp<ViewStyle> annotation (react-native's own type, unaware of reanimated):
  // drawerStyle/animatedSizeStyle come from useAnimatedStyle, which under reanimated 4.x's types
  // returns an opaque AnimatedStyleHandle rather than a plain style object. Left uninferred, this
  // is checked structurally against Animated.View's own `style` prop below, whose type (reanimated's
  // AnimatedStyle<ViewStyle>) already accounts for that handle.
  const drawerOuterStyle = contentSize ? [styles.drawer, positionStyle, drawerStyle, animatedSizeStyle, { zIndex: zIndex + 1 }] : [styles.drawer, positionStyle, sizeStyle, drawerStyle, { zIndex: zIndex + 1 }]
  // contentSize's clip (clipOverflowStyle) + flex axis, previously on drawerOuterStyle itself, now
  // live on this inner wrapper instead, so the outer stays unclipped for the handle strip's sake.
  const contentClipStyle: StyleProp<ViewStyle> = [fillStyle, clipOverflowStyle, { flexDirection: vertical ? 'column' : 'row' }]

  // Dismiss-and-expand handle: a strip pinned to the edge closest to the closed direction (the edge
  // the panel slides back toward), gesture-matched to `side` the same way DrawerEdgeSwipe is. With no
  // maxHeight/maxWidth it's a simple two-point toggle, same as before: starts from the OPEN/rest
  // position (restOffset, which equals 0 in that case) and commits toward `closedOffset` or springs
  // back. With one, it's three points along the same axis - closedOffset, restOffset, and fully
  // expanded (0) - and the drag can commit toward whichever of those neighbors it's currently
  // nearest, in either direction. Deliberately its own hit area rather than the whole panel, so it
  // can't steal touches from arbitrary interactive content inside `children`.
  // A peeking panel can't be dragged further shut than its peek.
  const clampMin = Math.min(0, peekOffset)
  const clampMax = Math.max(0, peekOffset)

  // A single signed offset (e.g. closeDirection * 10) only arms the gesture for drags past that
  // threshold in ONE direction - exactly what the plain close-only case wants (dragging the "wrong"
  // way, further into "already open," should fall through rather than eat the touch), but it means a
  // drag toward expanding - the opposite direction - never activates the gesture at all. With no
  // maxHeight/maxWidth (restOffset always 0) that's fine, since there's nothing to expand into: keep
  // the single-direction threshold, unchanged from before. Once expansion is possible, the gesture
  // needs to recognize BOTH directions, so it switches to a symmetric range instead.
  // From the peek the drag goes the other way (open), so a peeking panel listens both ways too.
  const twoWay = restOffset !== 0 || peeks
  // A function, not one gesture: a peeking panel's content drags it too (see contentGesture below),
  // and a gesture object can only be attached to one GestureDetector.
  const makeAxisGesture = () =>
    vertical
      ? Gesture.Pan()
          .activeOffsetY(twoWay ? [-10, 10] : closeDirection * 10)
          .failOffsetX([-15, 15])
      : Gesture.Pan()
          .activeOffsetX(twoWay ? [-10, 10] : closeDirection * 10)
          .failOffsetY([-15, 15])

  // Snapshotted at the start of each drag rather than assumed to be 0/restOffset: a drag can begin
  // mid-expansion (or even mid-spring, if a new touch interrupts one still settling), and onUpdate
  // needs to offset from wherever the panel actually was, not always from rest.
  const gestureStartOffset = useSharedValue(closedOffset)

  // react-native-gesture-handler's own Tap, not @rific/feedback-press's plain-RN Pressable: this
  // sits in the same GestureDetector-based system as the panel's own drag handle below, rather
  // than mixing RNGH's native recognizers with RN's separate classic responder system on the one
  // view in the tree (the backdrop) that most needs to reliably win a touch over whatever's behind
  // it, including a consumer's own full-screen canvas gestures (e.g. Swirlio's pan/pinch/rotation).
  const backdropTapGesture = Gesture.Tap()
    .enabled(open && blockingBackdrop)
    .onEnd((_event, success) => {
      if (success) scheduleOnRN(callWorkletCallback, closeKey)
    })

  // A peeking panel's handle stays live while closed, so it can be dragged open from the peek.
  const withDragHandlers = (axisGesture: ReturnType<typeof makeAxisGesture>) =>
    axisGesture
      .enabled(open || peeks)
      .onStart(() => {
        'worklet'
        gestureStartOffset.value = translateOffset.value
      })
      .onUpdate((event) => {
        'worklet'
        const translation = vertical ? event.translationY : event.translationX
        // Same SharedValue false positive as the open/close effect above (see its comment).

        translateOffset.value = Math.min(clampMax, Math.max(clampMin, gestureStartOffset.value + translation))
      })
      .onEnd((event) => {
        'worklet'
        const velocity = vertical ? event.velocityY : event.velocityX
        // Everything below works in "closing-direction" units (closeDirection-normalized), where 0 is
        // always fully expanded and larger is always closer to closed, regardless of `side`'s sign
        // convention - the same trick the old single-segment formula used, just reused per segment.
        const velocityD = velocity * closeDirection
        const currentD = translateOffset.value * closeDirection
        const restD = restOffset * closeDirection // 0 when there's no maxHeight/maxWidth
        let target: number
        let closing = false
        if (currentD <= restD) {
          // Between rest (this segment's "start," at progress 0) and fully expanded (its far end, at
          // progress 1): traveled = restD - currentD, since currentD counts down from restD to 0 as
          // the drag moves toward expanding. Same 1/3-traveled threshold as the rest/closed segment
          // below, just scoped to this segment's own length and direction; a fast fling toward
          // expanding (velocityD very negative - the opposite sign from the closing fling below) also
          // commits, regardless of distance covered.
          const progress = restD > 0 ? (restD - currentD) / restD : 1
          target = progress > 1 / 3 || velocityD < -VELOCITY_THRESHOLD ? 0 : restOffset
        } else {
          // Between rest and closed (the peek, when there is one). Identical formula (and, with no
          // maxHeight/maxWidth or peek, identical numbers) to the pre-expansion version of this gesture:
          // restD is 0 and this segment's own length is effectiveSize, exactly like `effectiveSize` was
          // the sole threshold denominator before; a peek shortens the segment by what stays on screen.
          // Guarded the same way as the expand branch above, for the same reason (see backdropStyle's
          // comment): effectiveSize can be transiently 0 on web pre-hydration.
          const segment = effectiveSize - peek
          const progress = segment > 0 ? (currentD - restD) / segment : 1
          // From the peek the same third counts the other way: dragged a third of the way open (two
          // thirds left), or flung open, it commits open.
          closing = open ? progress > 1 / 3 || velocityD > VELOCITY_THRESHOLD : !(progress < 2 / 3 || velocityD < -VELOCITY_THRESHOLD)
          target = closing ? peekOffset : restOffset
        }
        // Opening from the peek always comes to rest first: the parent's `open` then springs it to
        // restOffset anyway, so a drag past rest toward expanded isn't kept from a closed start.
        if (!open && !closing) target = restOffset
        // Same SharedValue false positive as the open/close effect above (see its comment).

        translateOffset.value = withSpring(target, SPRING)
        if (closing && open) scheduleOnRN(callWorkletCallback, closeKey)
        if (!closing && !open) scheduleOnRN(callWorkletCallback, openKey)
      })

  // pressToToggle's press, on the handle or on the panel (the panel's only with a peek). Raced against
  // the drag it shares a view with: the drag takes over once a finger has moved 10px, and a press is a
  // finger that lifts before that. On an open panel the press only reaches as far as its peek, from
  // the edge nearest the open side (a hit area measured from that edge): a touch anywhere else never
  // reaches it, so it never takes the touch from the content there (on iOS a gesture that's recognized
  // cancels the touches of the native views under it, a text field's among them). Failing the press
  // once a touch landed outside the peek didn't do: on the web the press began afresh after it.
  const pressSize = peekPressSize ?? peek
  const peekArea = side === 'bottom' ? { top: 0, height: pressSize } : side === 'top' ? { bottom: 0, height: pressSize } : side === 'right' ? { left: 0, width: pressSize } : { right: 0, width: pressSize }
  const makeTogglePress = (onPanel: boolean) => {
    const press = Gesture.Tap()
      .maxDistance(10)
      .enabled(pressToToggle && (onPanel ? peeks : open || peeks))
      .onEnd((_event, success) => {
        'worklet'
        if (success) scheduleOnRN(callWorkletCallback, open ? closeKey : openKey)
      })
    return onPanel && open ? press.hitSlop(peekArea) : press
  }
  const withTogglePress = <T extends ReturnType<typeof makeAxisGesture>>(drag: T, onPanel: boolean) => (pressToToggle ? Gesture.Race(drag, makeTogglePress(onPanel)) : drag)

  const handleGesture = withTogglePress(withDragHandlers(makeAxisGesture()), false)
  // A peeking panel drags by its content as well as its handle, open or at the peek: what peeks is
  // what someone reaches for, as with a maps app's sheet. The pan only takes over once a finger has
  // moved 10px along the axis, so a tap still reaches the content (a summary that opens on a tap, a
  // button). Off without a peek, where content stays free of the panel's gestures as always.
  const contentGesture = withTogglePress(withDragHandlers(makeAxisGesture()).enabled(peeks), true)

  // The whole strip along the closed-direction edge is grabbable, flush against it, not just the
  // small pill drawn inside it, so there's nothing precise to aim for. It spans the full length of
  // that edge (the panel's full height for left/right, full width for top/bottom), same as the
  // panel itself, so it's reachable from anywhere along the edge, not just near the visible pill.
  const HANDLE_STRIP_THICKNESS = 28
  // The strip's actual grabbable box extends HANDLE_HIT_SLOP further into the panel, past its own
  // visual thickness, for a comfortable finger target (28 + 20 = 48px, matching Material Design's
  // minimum touch target) without the pill itself growing or the strip visually eating panel space.
  // Deliberately not done via Gesture.Pan().hitSlop(): react-native-gesture-handler's web backend
  // binds its pointer listeners directly to the strip's own DOM node, so a pointer genuinely outside
  // that node's rendered box never reaches the handler there at all - hitSlop only helps on native,
  // where the OS extends the touch region a different way. Growing the real box, below, works
  // everywhere a pointer/touch can actually land.
  const HANDLE_HIT_SLOP = 20
  const HANDLE_STRIP_TOTAL_THICKNESS = HANDLE_STRIP_THICKNESS + HANDLE_HIT_SLOP
  const handleStripSizeStyle: ViewStyle = vertical ? { height: HANDLE_STRIP_TOTAL_THICKNESS, left: 0, right: 0 } : { bottom: 0, top: 0, width: HANDLE_STRIP_TOTAL_THICKNESS }
  // Sits OUTSIDE the panel's own box rather than claiming interior visual space. Anchored from the
  // FAR (backdrop-facing) edge - the opposite side from `side` - since that edge's distance from the
  // panel is the one constant here (always exactly HANDLE_STRIP_THICKNESS past the panel, same as
  // before this box grew): [oppositeSide]: -HANDLE_STRIP_THICKNESS fixes it there, and the box's full
  // HANDLE_STRIP_TOTAL_THICKNESS width/height extends back from that fixed point, covering the
  // original strip's footprint plus HANDLE_HIT_SLOP more, into the panel. `right`/`left`/`top`/
  // `bottom` values are always relative to the parent's actual current edge, so - like the old
  // percentage-based version - this still tracks correctly while contentSize is animating the
  // panel's size. Requires drawerOuterStyle to stay unclipped (see its comment above) or this would
  // be cut off.
  const oppositeSide = side === 'left' ? 'right' : side === 'right' ? 'left' : side === 'top' ? 'bottom' : 'top'
  const handleStripEdgeStyle: ViewStyle = { [oppositeSide]: -HANDLE_STRIP_THICKNESS }
  // React Native sizes width/height as the outer box (unlike default web CSS box-sizing), so this
  // padding - on the panel-facing side only - shrinks just the flex CONTENT area back down to the
  // original 28px, without changing the box's own outer bounds. alignItems/justifyContent below then
  // center the pill within that content area, landing it at exactly its pre-hit-slop spot: only the
  // invisible margin around it grew.
  const handleStripPaddingStyle: ViewStyle = side === 'left' ? { paddingLeft: HANDLE_HIT_SLOP } : side === 'right' ? { paddingRight: HANDLE_HIT_SLOP } : side === 'top' ? { paddingTop: HANDLE_HIT_SLOP } : { paddingBottom: HANDLE_HIT_SLOP }
  const handlePillStyle: ViewStyle = vertical ? { height: 6, width: 64 } : { height: 64, width: 6 }
  const handleStripInteractionStyle: ViewStyle = { zIndex: zIndex + 2, pointerEvents: open || peeks ? 'auto' : 'none' }
  // react-native-web reads `cursor` straight off style; native ignores the unknown key. ViewStyle (the
  // native type these files are typed against) has no such property, hence the cast.
  const webCursorStyle = { cursor: Platform.OS === 'web' ? 'pointer' : undefined } as ViewStyle

  // The strip floats outside the panel's own box (see handleStripEdgeStyle above), so unlike the
  // panel's own content, it isn't carried off-screen by the panel's close translation: that
  // translation is only ever calibrated to hide the panel's own maxEffectiveSize, not the strip's
  // extra thickness beyond it. Once less than the strip's own thickness of panel remains visible,
  // there's no panel edge left for it to be flush against, so it's hidden - otherwise it wells up
  // sitting right at the screen edge looking like the drawer is still (a little) open, even at rest
  // fully closed. visibleSize mirrors the gesture's own D-space trick above: 0 at fully closed,
  // maxEffectiveSize at fully expanded, regardless of `side`'s sign convention.
  const handleVisibilityStyle = useAnimatedStyle(() => {
    const visibleSize = maxEffectiveSize - translateOffset.value * closeDirection
    return { opacity: visibleSize >= HANDLE_STRIP_THICKNESS ? 1 : 0 }
  })

  // Ramps smoothly over the shadow's own visual extent (how far its blur can actually reach past
  // the panel's true edge) rather than snapping like the handle strip's own binary visibleSize
  // check above: by the time visibleSize passes that point, the panel edge itself is already
  // further onto the screen than the shadow ever bled, so there's no longer a "fake" shadow to
  // distinguish from a real one - full opacity is correct from there on. Always computed (hooks
  // can't be called conditionally) even when panelShadow is falsy; harmless, since the style is
  // never applied to anything in that case.
  const panelShadowFadeDistance = panelShadowBlurRadius + panelShadowDistance
  const panelShadowVisibilityStyle = useAnimatedStyle(() => {
    const visibleSize = maxEffectiveSize - translateOffset.value * closeDirection
    return { opacity: Math.min(1, Math.max(0, visibleSize / panelShadowFadeDistance)) }
  })

  return (
    <>
      <Animated.View pointerEvents={backdropPointerEvents} style={[styles.backdropPosition, { zIndex }]}>
        {/* The dimming tint is its own child, carrying the actual black backgroundColor and
        backdropStyle's animated opacity, separate from the tap-catching view below and from the
        OUTER container above (which must stay paint-free, not just visually transparent at
        opacity 0): on iOS, a view at opacity 0 (e.g. backdropOpacity={0}, an intentional no-dim
        backdrop - see controlGroups.tsx) is excluded from hit-testing entirely by UIKit,
        regardless of pointerEvents. That's fine for a purely decorative tint, but it would
        silently make the whole backdrop untouchable too if the SAME view carried both - and if
        the outer container carried the background color instead, it would paint solid black at
        full opacity at all times (no animated opacity of its own), open or not. */}
        <Animated.View style={[styles.backdropTint, backdropStyle]} pointerEvents='none' />
        <GestureDetector gesture={backdropTapGesture}>
          {/* collapsable={false}: this view has no paint properties of its own (no background,
          no animated style), exactly the shape React Native's view-flattening optimizer removes
          from the native tree on native platforms - leaving the GestureDetector above with no real
          view left to attach its tap recognizer to, so it would silently never receive a touch.
          backdropTapAreaStyle shrinks this view's own bounds to exclude the panel's footprint -
          see its own comment above for why that matters specifically on web. */}
          <Animated.View collapsable={false} style={[StyleSheet.absoluteFill, backdropTapAreaStyle]} />
        </GestureDetector>
      </Animated.View>
      {/* panelClip is a NEW, unconditional clipping ancestor around the panel - NOT the same box as
          drawerOuterStyle/styles.drawer, and deliberately not itself transformed. drawerOuterStyle
          carries the open/closed translate (drawerStyle) and is anchored flush to its edge at its
          FULL maxEffectiveSize (sizeStyle) - so a "closed" panel is never actually removed from the
          tree, only slid to closedOffset, which for side='right'/'bottom' lands at a POSITIVE
          coordinate just past the visible edge (see geometry.ts's getClosedOffset - left/top land at
          NEGATIVE coordinates instead, which ordinary page scroll can't reach, which is why this only
          ever showed up on right/bottom drawers). With nothing upstream constraining that positive
          offset, react-native-web's host page treats the translated-but-still-full-size panel as real
          document content sitting just outside the viewport, which grows the page's scrollable area -
          scrolling into it reveals a fully rendered "closed" panel. Adding overflow:'hidden' directly
          to styles.drawer itself is NOT the fix: that's the same box the transform moves, so its own
          clip region would travel with it and cut off the handle strip below, which is deliberately
          positioned outside drawerOuterStyle's bounds (see its own comment). panelClip instead fills
          the drawer's whole mount area (never itself transformed) and clips ITS bounds, which stay
          fixed regardless of where the translated panel inside it currently sits - so the handle strip
          (well within panelClip's much larger box) is unaffected, while a closed panel translated past
          panelClip's edge is clipped from paint and stops contributing to page scroll extent.
          pointerEvents='box-none': this wrapper spans the full mount area purely to establish the clip
          boundary - it must never itself catch a touch, only its real content underneath should.
          zIndex + 1 (the panel's own tier) ON panelClip itself: react-native-web gives every View
          z-index 0, which makes panelClip a stacking context of its own, so the panel's zIndex + 1
          only ranks it inside panelClip. Without a tier here, the backdrop (zIndex, a sibling of
          panelClip) painted over the whole panel, tint included, and an open drawer's own content
          read as dimmed and disabled. Its overflow is clipOverflowStyle, never a plain 'hidden': see
          that style's comment for how a web overflow:hidden box got scrolled off its edge. */}
      <View pointerEvents='box-none' style={[styles.panelClip, clipOverflowStyle, { zIndex: zIndex + 1 }]}>
        <Animated.View style={drawerOuterStyle}>
          {/* pointerEvents='none': purely decorative, drawn outside the panel's own box (a directional
              box-shadow never paints over the box's own content area), so it has no business
              intercepting anything even at full opacity. Absolutely filled to the panel's own current
              bounds, contentSize included, rather than a fixed size, so it tracks that animation too. */}
          {resolvedPanelShadow && <Animated.View pointerEvents='none' style={[StyleSheet.absoluteFill, panelShadowStyle, panelShadowVisibilityStyle]} />}
          {peeks ? (
            <GestureDetector gesture={contentGesture}>
              {/* collapsable={false}: paint-free, so the native view flattener would otherwise remove it
                  and leave the detector nothing to attach to (see the backdrop's tap-catcher). With
                  pressToToggle, a peeking panel is a button all over, so the web's pointer shows over it
                  as over the handle (only the handle's strip did: the rest of the peek kept the arrow).
                  Open, only the peek is, and there's no view of the drawer's own over just that part:
                  the content marks it (a `cursor: 'pointer'` on its summary). */}
              <View collapsable={false} style={[StyleSheet.absoluteFill, pressToToggle && !open ? webCursorStyle : null]}>
                {contentSize ? <View style={contentClipStyle}>{fill}</View> : fill}
              </View>
            </GestureDetector>
          ) : contentSize ? (
            <View style={contentClipStyle}>{fill}</View>
          ) : (
            fill
          )}
          {dismissible && (
            <GestureDetector gesture={handleGesture}>
              {/* pointerEvents mirrors handleGesture's own .enabled(open) above, the same way the
                  backdrop's tap-catcher mirrors backdropTapGesture's .enabled(open && blockingBackdrop)
                  just above - handleVisibilityStyle's opacity already fades this strip out once the
                  panel's closed, but opacity alone doesn't stop hit-testing on web/Android (unlike iOS,
                  which excludes opacity-0 views from hit-testing regardless of pointerEvents - see the
                  backdrop tint's own comment on that asymmetry). Left at 'auto' while closed, this
                  48px-wide strip sits at zIndex+2 flush against the screen edge closest to `side` -
                  easy to land a consumer's own edge-anchored chrome (an app bar icon, say) in that same
                  band - and swallows taps meant for whatever's underneath it despite being invisible
                  AND, since the gesture itself is disabled here too, unable to do anything with them
                  either. */}
              <Animated.View style={[styles.handleStrip, handleStripSizeStyle, handleStripEdgeStyle, handleStripPaddingStyle, webCursorStyle, handleVisibilityStyle, handleStripInteractionStyle]}>{showHandle && <View style={[styles.handlePill, handlePillStyle, { backgroundColor: colors.surface }]} />}</Animated.View>
            </GestureDetector>
          )}
        </Animated.View>
      </View>
    </>
  )
}

const styles = StyleSheet.create({
  anchorBottom: {
    bottom: 0,
    left: 0,
    right: 0
  },
  anchorLeft: {
    bottom: 0,
    left: 0,
    top: 0
  },
  anchorRight: {
    bottom: 0,
    right: 0,
    top: 0
  },
  anchorTop: {
    left: 0,
    right: 0,
    top: 0
  },
  backdropPosition: {
    bottom: 0,
    left: 0,
    position: 'absolute',
    right: 0,
    top: 0
  },
  backdropTint: {
    backgroundColor: '#000',
    bottom: 0,
    left: 0,
    position: 'absolute',
    right: 0,
    top: 0
  },
  drawer: {
    position: 'absolute'
  },
  handlePill: {
    borderRadius: 3
  },
  handleStrip: {
    alignItems: 'center',
    justifyContent: 'center',
    position: 'absolute'
  },
  // See the comment above <View style={styles.panelClip}> in the render - the unconditional clip
  // ancestor that keeps a translated-off-screen "closed" panel from inflating page scroll extent.
  // Its overflow comes from clipOverflowStyle in the render, since it differs per platform.
  panelClip: {
    bottom: 0,
    left: 0,
    position: 'absolute',
    right: 0,
    top: 0
  }
})
