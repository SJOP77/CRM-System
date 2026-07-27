/**
 * Loads a handful of example projects so you can see how the system behaves
 * before putting real data in. Safe to run more than once: projects are matched
 * on project number, so it updates rather than duplicating.
 *
 *   npm run seed
 */

import { addComment, createProject, createReminder, upsertContact } from '../src/api.js';
import { DATA_DIR } from '../src/config.js';
import { getDb } from '../src/db.js';
import { addDays, today } from '../src/util.js';
import { TEMPLATE_PRESETS } from '../src/templates.js';

const db = getDb();

const EXAMPLES = [
  {
    project_number: 'P-2601',
    project_name: 'Riverside Hotel - Spa & Wet Areas',
    project_manager: 'John Campbell',
    estimated_value: '265000',
    estimated_order_date: addDays(today(), 96),
    status: 'Specifying',
    contacts: {
      specifier: {
        company: 'Fowler Marsh Architects',
        contact_name: 'Priya Shah',
        email: 'priya.shah@fowlermarsh.example.co.uk',
        phone: '0141 555 0110',
      },
      main_contractor: {
        company: 'Barr Construction',
        contact_name: 'Alice Nolan',
        email: 'a.nolan@barrconstruction.example.co.uk',
        phone: '0141 555 0187',
      },
    },
    comments: [
      'Samples of the large-format porcelain sent to Priya. She is pushing for the slip-rated finish in the changing rooms.',
      'Tender returns expected next month. Tiling package not yet let - worth chasing Barr monthly.',
    ],
    reminders: ['tiling_contractor_appointed', 'specification_progress'],
  },
  {
    project_number: 'P-2604',
    project_name: 'City Library Refurbishment',
    project_manager: 'Dana Reid',
    estimated_value: '88500',
    estimated_order_date: addDays(today(), 34),
    status: 'Tender',
    contacts: {
      specifier: {
        company: 'Hollis Design Partnership',
        contact_name: 'Tom Hollis',
        email: 't.hollis@hollisdesign.example.co.uk',
      },
      main_contractor: {
        company: 'Kearns & Sons',
        contact_name: 'Michael Kearns',
        email: 'mkearns@kearnsandsons.example.co.uk',
      },
    },
    comments: ['Priced against the original spec. Watch for a value-engineering exercise.'],
    reminders: ['tiling_contractor_appointed'],
  },
  {
    project_number: 'P-2611',
    project_name: 'Northgate Leisure Centre',
    project_manager: 'John Campbell',
    estimated_value: '412000',
    estimated_order_date: addDays(today(), 12),
    status: 'Awarded',
    contacts: {
      specifier: {
        company: 'Fowler Marsh Architects',
        contact_name: 'Priya Shah',
        email: 'priya.shah@fowlermarsh.example.co.uk',
      },
      main_contractor: {
        company: 'Glenmore Build',
        contact_name: 'Ruth Adeyemi',
        email: 'r.adeyemi@glenmorebuild.example.co.uk',
      },
      tiling_contractor: {
        company: 'Kane Tiling Contractors',
        contact_name: 'Sam Kane',
        email: 'sam@kanetiling.example.co.uk',
        phone: '0131 555 0143',
      },
    },
    comments: ['Tiling contractor appointed. Confirm the call-off programme before ordering.'],
    reminders: ['programme_and_order_date'],
  },
  {
    project_number: 'P-2615',
    project_name: 'Harbour View Apartments (Phase 2)',
    project_manager: 'Dana Reid',
    estimated_value: '156000',
    estimated_order_date: addDays(today(), 210),
    status: 'Lead',
    contacts: {
      main_contractor: {
        company: 'Salt & Pike Developments',
        contact_name: 'Elena Pike',
        email: 'elena@saltpike.example.co.uk',
      },
    },
    comments: ['Early enquiry from the developer. No drawings yet.'],
    reminders: ['quarterly_review'],
  },
  {
    project_number: 'P-2588',
    project_name: 'Old Mill Conversion',
    project_manager: 'John Campbell',
    estimated_value: '74000',
    estimated_order_date: addDays(today(), -40),
    status: 'Lost',
    contacts: {
      main_contractor: { company: 'Dunbar Contracts', contact_name: 'Ian Dunbar', email: '' },
    },
    comments: ['Lost on price - the tiling contractor sourced direct from an importer.'],
    reminders: [],
  },
];

let created = 0;
let updated = 0;

for (const example of EXAMPLES) {
  const { comments, reminders, contacts, ...fields } = example;

  const existing = db
    .prepare('SELECT id FROM projects WHERE project_number = ?')
    .get(fields.project_number);

  let projectId;
  if (existing) {
    projectId = existing.id;
    for (const [role, contact] of Object.entries(contacts)) {
      upsertContact(db, projectId, role, contact, role);
    }
    updated += 1;
  } else {
    projectId = createProject(db, { ...fields, contacts }).id;
    created += 1;

    for (const body of comments) {
      addComment(db, projectId, { body, author: fields.project_manager });
    }

    // Stagger the first due dates so the calendar has something to show.
    let offset = 2;
    for (const presetId of reminders) {
      const preset = TEMPLATE_PRESETS.find((p) => p.id === presetId);
      if (!preset) continue;
      createReminder(db, projectId, {
        role: preset.role,
        title: preset.title,
        frequency: preset.frequency,
        subject: preset.subject,
        body: preset.body,
        next_due: addDays(today(), offset),
      });
      offset += 5;
    }
  }
}

console.log(`Seeded example data into ${DATA_DIR}`);
console.log(`  ${created} project(s) created, ${updated} already present and refreshed`);
console.log('Start the server with "npm start" and open http://127.0.0.1:3000');
