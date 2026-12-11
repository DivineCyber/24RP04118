# RP Musanze Final Year Project Portal

Node.js and Express application for student accounts, proposal submission and review, project discovery, supervisor assignment, progress updates, and final deliverables.

## Requirements

- Node.js 18 or later
- MySQL or MariaDB

## Setup

1. Create/import the `fyp` database. A starter schema is provided in `schema.sql`.
2. Set the database host, username, password, and database in `config/db.js` if they differ from the local defaults.
3. Install dependencies with `npm install`.
4. Start the app with `npm run dev` or `npm start`.
5. Sign in as administrator with the fixed credentials in `config/admin-credentials.js`.
6. Review student and staff account directories, then review proposals and assign a registered supervisor.

Students choose from 10 program options across six departments when registering at `/register`. Information Technology and e-Commerce are separate departments, each with one matching option. Existing accounts assigned to an option outside the current list are asked to choose a current program after login; their past projects remain stored. Supervisors choose one of the six departments when registering at `/supervisor/register`; existing supervisors can have their department set on the administrator's Staff accounts page. A proposal can only be assigned to a registered supervisor from the department associated with the student's option. The fixed administrator signs in at `/admin/login` using the credentials in `config/admin-credentials.js`.

Students can submit, edit, and delete pending proposals; search approved and active projects; view feedback, supervisor assignments, and progress; exchange messages with an assigned supervisor; and save links to their dissertation and source repository after project completion.

## Database notes

The database uses the five requested tables: `student`, `option`, `department`, `project`, and `supervisor`. The application adds required project and registration columns when missing, keeps each project's latest progress and conversation in its `project` row, and seeds six departments with 10 current program options. Older options stay stored for existing projects but are unavailable for new student registrations. The department-to-option mapping is defined in `config/db.js`. Administrator credentials are not stored in a database table.
