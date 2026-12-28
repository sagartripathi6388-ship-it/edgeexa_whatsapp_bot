import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildIntakeCreatedText,
  handleIntakeMessage,
  isIntakeUploaderAllowed,
} from '../src/bot/intakeFlow.js';
import { extractAttachmentInfo, unwrapMessageContent } from '../src/bot/whatsapp.js';
import { GroupConfig } from '../src/models/GroupConfig.js';
import {
  formatDuplicateMessage,
  matchDuplicateInList,
  normalizeCandidateName,
} from '../src/services/cvDedupe.js';

const sampleCandidates = [
  {
    _id: '1',
    candidateId: 'EMP-101',
    name: 'Narendra Reddy',
    platform: 'ServiceNow',
    platformNormalized: 'servicenow',
    modules: ['ITSM', 'Now Assist'],
    modulesNormalized: ['itsm', 'now assist'],
    experienceYearsMin: 5,
    availability: 'Immediate',
    cvFileHash: 'a'.repeat(64),
    cvImageUrl: 'https://res.cloudinary.com/demo/image/upload/emp-101.jpg',
    salaryRange: 'SECRET-20-LPA',
    active: true,
  },
  {
    _id: '2',
    candidateId: 'EMP-102',
    name: 'Rahul Sharma',
    platform: 'ServiceNow',
    platformNormalized: 'servicenow',
    modules: ['IRM', 'ITSM'],
    modulesNormalized: ['irm', 'itsm'],
    experienceYearsMin: 6,
    availability: '15 Days',
    cvFileHash: 'b'.repeat(64),
    cvImageUrl: null,
    salaryRange: 'SECRET-22-LPA',
    active: true,
  },
  {
    _id: '3',
    candidateId: 'EMP-103',
    name: 'Rahul Verma',
    platform: 'Ivanti',
    platformNormalized: 'ivanti',
    modules: ['ISM'],
    modulesNormalized: ['ism'],
    experienceYearsMin: 4,
    availability: 'Immediate',
    cvFileHash: 'c'.repeat(64),
    cvImageUrl: null,
    active: true,
  },
];

describe('cvDedupe 2-layer duplicate detection', () => {
  it('normalizes candidate names consistently', () => {
    assert.equal(normalizeCandidateName('Mr. Narendra  Reddy!'), 'narendra reddy');
    assert.equal(normalizeCandidateName('Dr. Rahul-Sharma'), 'rahul sharma');
  });

  it('catches exact SHA-256 file duplicates', () => {
    const dup = matchDuplicateInList(sampleCandidates, {
      cvFileHash: 'a'.repeat(64),
      name: 'Different Name',
    });
    assert.equal(dup?.candidateId, 'EMP-101');
    assert.equal(dup?.matchType, 'FILE_HASH');
    assert.match(formatDuplicateMessage(dup), /duplicate record \(EMP-101 — Narendra Reddy\)/i);
    assert.match(formatDuplicateMessage(dup, { forWhatsApp: true }), /Admin Panel/i);
  });

  it('catches same employee data across different file formats (PDF vs DOCX) without false positives', () => {
    const dataDup = matchDuplicateInList(sampleCandidates, {
      cvFileHash: 'd'.repeat(64),
      name: 'Narendra Reddy',
      platform: 'ServiceNow',
      modules: ['ITSM', 'CMDB'],
      experienceYearsMin: 6,
    });
    assert.equal(dataDup?.candidateId, 'EMP-101');
    assert.equal(dataDup?.matchType, 'DATA_MATCH');

    // Same name, completely different platform & modules -> NOT a duplicate.
    const differentPerson = matchDuplicateInList(sampleCandidates, {
      cvFileHash: 'e'.repeat(64),
      name: 'Rahul Sharma',
      platform: 'Ivanti',
      modules: ['Neurons'],
      experienceYearsMin: 10,
    });
    assert.equal(differentPerson, null);
  });
});

describe('GroupConfig single intake group schema', () => {
  it('supports mode, intakeAllowedPhones, intakeAllowFromMe, and partial unique index', () => {
    assert.ok(GroupConfig.schema.path('mode'));
    assert.ok(GroupConfig.schema.path('intakeAllowedPhones'));
    assert.ok(GroupConfig.schema.path('intakeAllowFromMe'));
    const indexes = GroupConfig.schema.indexes();
    const hasPartialUnique = indexes.some(
      ([fields, opts]) =>
        fields.ownerPhone === 1 &&
        fields.mode === 1 &&
        opts?.unique === true &&
        opts?.partialFilterExpression?.mode === 'intake',
    );
    assert.equal(hasPartialUnique, true);
  });
});

describe('WhatsApp documentWithCaptionMessage & attachment extraction', () => {
  it('unwraps documentWithCaptionMessage and distinguishes PDF/DOCX vs unsupported files', () => {
    const pdfWithCaption = {
      documentWithCaptionMessage: {
        message: {
          documentMessage: {
            fileName: 'Aarav.pdf',
            mimetype: 'application/pdf',
            caption: '@919999999999',
            fileLength: 102400,
          },
        },
      },
    };
    const unwrapped = unwrapMessageContent(pdfWithCaption);
    assert.equal(unwrapped?.type, 'documentMessage');
    assert.deepEqual(extractAttachmentInfo(pdfWithCaption), {
      kind: 'document',
      fileName: 'Aarav.pdf',
      mimeType: 'application/pdf',
      fileLength: 102400,
    });

    const docxMsg = {
      documentMessage: {
        fileName: 'Love_Resume.docx',
        mimetype: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        fileLength: 50000,
      },
    };
    assert.equal(extractAttachmentInfo(docxMsg).kind, 'document');

    const legacyDoc = {
      documentMessage: {
        fileName: 'old.doc',
        mimetype: 'application/msword',
        fileLength: 12000,
      },
    };
    assert.equal(extractAttachmentInfo(legacyDoc).kind, 'unsupported');

    const imageMsg = { imageMessage: { mimetype: 'image/jpeg' } };
    assert.equal(extractAttachmentInfo(imageMsg).kind, 'unsupported');
    assert.equal(extractAttachmentInfo({ conversation: 'hello' }).kind, 'none');
  });
});

describe('HR / CV Intake group permissions & state machine', () => {
  const intakeCfg = {
    mode: 'intake',
    enabled: true,
    intakeAllowedPhones: ['919876543210'],
    intakeAllowFromMe: true,
  };

  it('enforces per-member upload toggles and bot-number toggle', () => {
    assert.equal(
      isIntakeUploaderAllowed({ groupConfig: intakeCfg, senderPhoneDigits: '919876543210', fromMe: false }),
      true,
    );
    assert.equal(
      isIntakeUploaderAllowed({ groupConfig: intakeCfg, senderPhoneDigits: '918888888888', fromMe: false }),
      false,
    );
    assert.equal(
      isIntakeUploaderAllowed({ groupConfig: intakeCfg, senderPhoneDigits: '', fromMe: true }),
      true,
    );
    assert.equal(
      isIntakeUploaderAllowed({
        groupConfig: { ...intakeCfg, intakeAllowFromMe: false },
        senderPhoneDigits: '',
        fromMe: true,
      }),
      false,
    );
  });

  it('ignores untagged noise, opens 2-option HR menu on @tag, and politely rejects toggled-off members', () => {
    const noise = handleIntakeMessage({
      sessionState: 'NEW',
      text: 'good morning team',
      groupTriggered: false,
      canUpload: true,
      candidates: sampleCandidates,
    });
    assert.equal(noise.ignore, true);

    const untaggedDoc = handleIntakeMessage({
      sessionState: 'NEW',
      text: '',
      groupTriggered: false,
      canUpload: true,
      attachmentKind: 'document',
      candidates: sampleCandidates,
    });
    assert.equal(untaggedDoc.ignore, true);

    const menu = handleIntakeMessage({
      sessionState: 'NEW',
      text: 'hi',
      groupTriggered: true,
      canUpload: false,
      candidates: sampleCandidates,
    });
    assert.equal(menu.nextState, 'INTAKE_MENU');
    assert.match(menu.replies[0].text, /1\. 📄 \*Upload CV\*/);
    assert.match(menu.replies[0].text, /2\. 📸 \*View Employee Snapshot\*/);

    // Toggled-OFF user gets polite permission message when picking 1 or attaching CV.
    const deniedPick = handleIntakeMessage({
      sessionState: 'INTAKE_MENU',
      text: '1',
      canUpload: false,
      candidates: sampleCandidates,
    });
    assert.equal(deniedPick.nextState, 'INTAKE_MENU');
    assert.match(deniedPick.replies[0].text, /don't have permission to upload CVs/i);

    const deniedDirectDoc = handleIntakeMessage({
      sessionState: 'NEW',
      groupTriggered: true,
      attachmentKind: 'document',
      canUpload: false,
      candidates: sampleCandidates,
    });
    assert.equal(deniedDirectDoc.action, undefined);
    assert.match(deniedDirectDoc.replies[0].text, /don't have permission to upload CVs/i);
  });

  it('routes allowed CV uploads, rejects non-PDF/DOCX, and supports lookup by ID, Name, and list without salaryRange', () => {
    const directUpload = handleIntakeMessage({
      sessionState: 'NEW',
      groupTriggered: true,
      attachmentKind: 'document',
      canUpload: true,
      candidates: sampleCandidates,
    });
    assert.equal(directUpload.action, 'INGEST_DOCUMENT');
    assert.equal(directUpload.nextState, 'INTAKE_AWAITING_CV');

    const wrongFile = handleIntakeMessage({
      sessionState: 'INTAKE_AWAITING_CV',
      attachmentKind: 'unsupported',
      canUpload: true,
      candidates: sampleCandidates,
    });
    assert.equal(wrongFile.nextState, 'INTAKE_AWAITING_CV');
    assert.match(wrongFile.replies[0].text, /Only \*PDF \(\.pdf\)\* and \*Word \(\.docx\)\*/i);

    const createdText = buildIntakeCreatedText(sampleCandidates[0]);
    assert.match(createdText, /EMP-101 — Narendra Reddy/);
    assert.match(createdText, /Profile Snapshot/);
    assert.doesNotMatch(createdText, /SECRET-20-LPA|salary/i);

    // List lookup
    const listRes = handleIntakeMessage({
      sessionState: 'INTAKE_SNAPSHOT_LOOKUP',
      text: 'list',
      canUpload: true,
      candidates: sampleCandidates,
    });
    assert.equal(listRes.replies[0].type, 'full_list_image');

    // ID lookup (uploaded image preferred)
    const idWithImg = handleIntakeMessage({
      sessionState: 'INTAKE_SNAPSHOT_LOOKUP',
      text: '101',
      canUpload: false,
      candidates: sampleCandidates,
    });
    assert.equal(idWithImg.replies[0].type, 'image');
    assert.doesNotMatch(JSON.stringify(idWithImg.replies), /SECRET-20-LPA|salary/i);

    // ID lookup (auto-generated fallback when cvImageUrl missing)
    const idAuto = handleIntakeMessage({
      sessionState: 'INTAKE_SNAPSHOT_LOOKUP',
      text: 'EMP-102',
      canUpload: false,
      candidates: sampleCandidates,
    });
    assert.equal(idAuto.replies[0].type, 'generated_snapshot');
    assert.doesNotMatch(JSON.stringify(idAuto.replies), /SECRET-22-LPA|salary/i);

    // Unique name search -> sends snapshot directly
    const uniqueName = handleIntakeMessage({
      sessionState: 'INTAKE_SNAPSHOT_LOOKUP',
      text: 'narendra',
      canUpload: false,
      candidates: sampleCandidates,
    });
    assert.equal(uniqueName.replies[0].type, 'image');

    // Multi name search -> lists matching IDs
    const multiName = handleIntakeMessage({
      sessionState: 'INTAKE_SNAPSHOT_LOOKUP',
      text: 'rahul',
      canUpload: false,
      candidates: sampleCandidates,
    });
    assert.match(multiName.replies[0].text, /Found \*2\* matching employees/);
    assert.match(multiName.replies[0].text, /EMP-102/);
    assert.match(multiName.replies[0].text, /EMP-103/);

    // Close lookup session
    const closeRes = handleIntakeMessage({
      sessionState: 'INTAKE_SNAPSHOT_LOOKUP',
      text: '0',
      canUpload: false,
      candidates: sampleCandidates,
    });
    assert.equal(closeRes.nextState, 'NEW');
  });
});
