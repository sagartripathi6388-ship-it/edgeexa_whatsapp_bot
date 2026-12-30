import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { prepareWhatsAppImage } from '../src/services/imagePrep.js';
import { renderCandidateListPng } from '../src/services/listImage.js';
import { renderCandidateSnapshotPng } from '../src/services/snapshotImage.js';

function isJpeg(buf) {
  return Buffer.isBuffer(buf) && buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
}

describe('prepareWhatsAppImage', () => {
  const sample = [
    {
      candidateId: 'EMP-101',
      name: 'Aarav',
      platform: 'ServiceNow',
      title: 'ITSM / ITOM Architect',
      modules: ['ITSM', 'ITOM', 'CMDB'],
      experienceYearsMin: 8,
      serviceNowExperience: '8+ Years',
      availability: 'Immediate',
      location: 'Remote',
      active: true,
    },
  ];

  it('converts bench list and profile PNGs to crisp JPEGs with base64 thumbnail and dimensions', async () => {
    for (const png of [renderCandidateListPng(sample), renderCandidateSnapshotPng(sample[0])]) {
      const prepared = await prepareWhatsAppImage(png);
      assert.equal(prepared.mimetype, 'image/jpeg');
      assert.equal(isJpeg(prepared.image), true);
      assert.ok(prepared.width > 0 && prepared.width <= 1600);
      assert.ok(prepared.height > 0);
      assert.equal(typeof prepared.jpegThumbnail, 'string');
      const thumbBuf = Buffer.from(prepared.jpegThumbnail, 'base64');
      assert.equal(isJpeg(thumbBuf), true);
      assert.ok(thumbBuf.length > 500 && thumbBuf.length < 60 * 1024, `unexpected thumb size: ${thumbBuf.length}`);
    }
  });

  it('falls back safely on invalid buffers without throwing', async () => {
    const bad = Buffer.from('not-an-image');
    const res = await prepareWhatsAppImage(bad);
    assert.equal(res.image, bad);
    assert.equal(res.mimetype, 'image/png');
    assert.equal(res.jpegThumbnail, undefined);
  });
});
