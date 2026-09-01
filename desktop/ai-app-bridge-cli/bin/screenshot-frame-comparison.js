'use strict';

const fs = require('node:fs');
const sharp = require('sharp');

const SAMPLE_WIDTH = 64;
const SAMPLE_HEIGHT = 96;
const SYSTEM_BAR_CROP_RATIO = 0.05;
const PIXEL_DELTA_THRESHOLD = 24;
// A dialog, permission sheet, or snackbar can occupy well under 2.5% of a
// phone frame while still invalidating the UIA tree captured between the two
// frames. The 64x96 sample and per-pixel delta threshold already suppress PNG
// encoding drift and tiny touch/spinner noise, so keep the aggregate threshold
// below a typical compact overlay but comfortably above a 24x24 transient.
const CHANGED_PIXEL_RATIO_THRESHOLD = 0.006;
const MEAN_CHANNEL_DELTA_THRESHOLD = 0.0025;

async function compareScreenshotFrames(firstScreenshot, secondScreenshot) {
  const firstBytes = screenshotFrameBytes(firstScreenshot);
  const secondBytes = screenshotFrameBytes(secondScreenshot);
  if (!firstBytes || !secondBytes) {
    return incomparable('frame_bytes_unavailable');
  }
  if (firstBytes.equals(secondBytes)) {
    return {
      comparable: true,
      changed: false,
      method: 'exact_bytes',
      changedPixelRatio: 0,
      meanChannelDelta: 0,
    };
  }

  try {
    const [firstMetadata, secondMetadata] = await Promise.all([
      sharp(firstBytes).metadata(),
      sharp(secondBytes).metadata(),
    ]);
    const firstDimensions = imageDimensions(firstMetadata);
    const secondDimensions = imageDimensions(secondMetadata);
    if (!firstDimensions || !secondDimensions) {
      return incomparable('image_dimensions_unavailable');
    }
    if (
      firstDimensions.width !== secondDimensions.width
      || firstDimensions.height !== secondDimensions.height
    ) {
      return {
        comparable: true,
        changed: true,
        method: 'dimension_mismatch',
        changedPixelRatio: 1,
        meanChannelDelta: 1,
      };
    }

    const crop = contentCrop(firstDimensions);
    const [firstSample, secondSample] = await Promise.all([
      normalizedSample(firstBytes, crop),
      normalizedSample(secondBytes, crop),
    ]);
    if (
      firstSample.info.width !== secondSample.info.width
      || firstSample.info.height !== secondSample.info.height
      || firstSample.info.channels !== secondSample.info.channels
      || firstSample.data.length !== secondSample.data.length
    ) {
      return incomparable('normalized_sample_mismatch');
    }

    const comparison = compareSamples(
      firstSample.data,
      secondSample.data,
      firstSample.info.channels,
    );
    return {
      comparable: true,
      changed: comparison.changedPixelRatio >= CHANGED_PIXEL_RATIO_THRESHOLD
        || comparison.meanChannelDelta >= MEAN_CHANNEL_DELTA_THRESHOLD,
      method: 'content_pixels',
      changedPixelRatio: roundedRatio(comparison.changedPixelRatio),
      meanChannelDelta: roundedRatio(comparison.meanChannelDelta),
    };
  } catch (_) {
    return incomparable('image_decode_failed');
  }
}

function screenshotFrameBytes(screenshot) {
  if (Buffer.isBuffer(screenshot)) return screenshot;
  if (!screenshot || typeof screenshot !== 'object') return null;
  const inline = screenshot.content?.dataBase64 || screenshot.dataBase64;
  if (typeof inline === 'string' && inline.length > 0) {
    return Buffer.from(inline, 'base64');
  }
  if (typeof screenshot.path !== 'string' || screenshot.path.length === 0) return null;
  try {
    return fs.readFileSync(screenshot.path);
  } catch (_) {
    return null;
  }
}

function imageDimensions(metadata) {
  const width = Number(metadata?.width);
  const height = Number(metadata?.height);
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    return null;
  }
  return { width, height };
}

function contentCrop({ width, height }) {
  const top = Math.min(height - 1, Math.round(height * SYSTEM_BAR_CROP_RATIO));
  const bottom = Math.min(height - top - 1, Math.round(height * SYSTEM_BAR_CROP_RATIO));
  return {
    left: 0,
    top,
    width,
    height: Math.max(1, height - top - bottom),
  };
}

async function normalizedSample(bytes, crop) {
  return sharp(bytes)
    .extract(crop)
    .flatten({ background: '#ffffff' })
    .toColorspace('srgb')
    .removeAlpha()
    .resize(SAMPLE_WIDTH, SAMPLE_HEIGHT, {
      fit: 'fill',
      kernel: sharp.kernel.lanczos3,
    })
    .raw()
    .toBuffer({ resolveWithObject: true });
}

function compareSamples(first, second, channels) {
  const pixelCount = Math.floor(first.length / channels);
  let changedPixels = 0;
  let totalChannelDelta = 0;
  for (let pixel = 0; pixel < pixelCount; pixel += 1) {
    const offset = pixel * channels;
    let greatestChannelDelta = 0;
    for (let channel = 0; channel < channels; channel += 1) {
      const delta = Math.abs(first[offset + channel] - second[offset + channel]);
      totalChannelDelta += delta;
      greatestChannelDelta = Math.max(greatestChannelDelta, delta);
    }
    if (greatestChannelDelta >= PIXEL_DELTA_THRESHOLD) changedPixels += 1;
  }
  return {
    changedPixelRatio: pixelCount > 0 ? changedPixels / pixelCount : 1,
    meanChannelDelta: first.length > 0 ? totalChannelDelta / (first.length * 255) : 1,
  };
}

function incomparable(reason) {
  return {
    comparable: false,
    changed: null,
    method: 'exact_fallback',
    reason,
  };
}

function roundedRatio(value) {
  return Number(value.toFixed(6));
}

module.exports = {
  compareScreenshotFrames,
  screenshotFrameBytes,
};
