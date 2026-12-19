# Image

Image is a plugin that shares one picture from your phone with compatible Pebble apps and watchfaces. It runs offline.
The original file stays in the photo picker. Image stores a reduced bitmap
without the filename or EXIF metadata. Any app with plugin access can read
the saved picture. Removing it stops new reads and refreshes subscribers.
Consumers may keep their own copies.

## Try it with Pinion

1. In the Pebble app, open Apps → Plugins → My Plugins → Image → Settings.
2. Choose a picture. Preview the crop on Time 2, Round 2, Time Round or a
   144 × 168 screen. Fill crops the edges. Fit adds transparent margins.
3. Tap Save picture. In Pinion, tap Add → Image → Source → Image → Picture.
4. For a background, drag the corners to the screen edges and put text above
   the image in the layer list.

The preview selector changes only the preview. The plugin API provides
the requested layer dimensions at read time. It does not identify the
connected watch to the settings page. Each request uses its own dimensions,
including full-screen 200 × 228 and 260 × 260, even if a different preview
was selected. The round mask is preview-only. Color previews show the
plugin pixels, before watchface-specific processing or monochrome conversion.

## For developers

Read the single instance of `image/photo` with `properties: ['picture']`
and `iconPixelSize: { w: 200, h: 228 }`, substituting your layer size.
The bitmap is in `properties.picture.image` (4 bpp, palette of up to 16
Pebble colors). No saved photo means no instances. Replacing a photo keeps
the same instance ID and refreshes subscribers. The master is capped at
300 pixels on its longest side. Small crops from wide photos may lose detail.

From the repository root run `scripts/build-app.sh image` for tests and the
PBW, or run `npm test --prefix image` for tests only.
