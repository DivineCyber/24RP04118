const express = require('express');
const session = require('express-session');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const adminCredentials = require('./config/admin-credentials');
const { db, connectDB, musanzeDepartmentCodes } = require('./config/db');

const app = express();
const PORT = 3000;
const projectUploadDirectory = path.join(__dirname, 'storage', 'project-uploads');
const maxProjectAttachmentBytes = 10 * 1024 * 1024;
const projectAttachmentExtensions = {
    dissertation: new Set(['.pdf', '.doc', '.docx']),
    source: new Set(['.zip', '.7z', '.rar'])
};
const musanzeDepartmentSqlList = musanzeDepartmentCodes.map(() => '?').join(', ');

function isStoredProjectAttachment(value) {
    return typeof value === 'string' && /^upload-[a-f0-9]{32}\.[a-z0-9]+$/i.test(value);
}

async function saveProjectAttachment(file, kind) {
    if (!file || !file.data) return null;
    const extension = path.extname(String(file.name || '')).toLowerCase();
    if (!projectAttachmentExtensions[kind]?.has(extension)) {
        throw new Error(kind === 'dissertation'
            ? 'Dissertation must be a PDF, DOC or DOCX file.'
            : 'Source code must be uploaded as a ZIP, 7Z or RAR archive.');
    }
    const match = String(file.data).match(/^data:([\w.+/-]+);base64,([A-Za-z0-9+/=\r\n]+)$/);
    if (!match) throw new Error(`The ${kind} attachment could not be read. Please choose it again.`);
    const buffer = Buffer.from(match[2], 'base64');
    if (!buffer.length || buffer.length > maxProjectAttachmentBytes) {
        throw new Error(`Each attachment must be no larger than 10 MB.`);
    }
    const startsWith = (...bytes) => bytes.every((byte, index) => buffer[index] === byte);
    const validSignature = extension === '.pdf' ? buffer.subarray(0, 5).toString() === '%PDF-'
        : extension === '.doc' ? startsWith(0xd0, 0xcf, 0x11, 0xe0)
        : ['.docx', '.zip'].includes(extension) ? startsWith(0x50, 0x4b)
        : extension === '.7z' ? startsWith(0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c)
        : extension === '.rar' ? buffer.subarray(0, 4).toString() === 'Rar!'
        : false;
    if (!validSignature) throw new Error(`The selected ${kind} file does not match its file type.`);
    const storedName = `upload-${crypto.randomBytes(16).toString('hex')}${extension}`;
    await fs.promises.mkdir(projectUploadDirectory, { recursive: true });
    await fs.promises.writeFile(path.join(projectUploadDirectory, storedName), buffer, { flag: 'wx' });
    return storedName;
}

async function saveProposalAttachments(body) {
    const saved = {};
    try {
        saved.dissertation = await saveProjectAttachment(body.ProjectDissertationFile, 'dissertation');
        saved.source = await saveProjectAttachment(body.ProjectSourceCodeFile, 'source');
        return saved;
    } catch (error) {
        await Promise.all(Object.values(saved).filter(Boolean).map(name =>
            fs.promises.unlink(path.join(projectUploadDirectory, name)).catch(() => {})
        ));
        throw error;
    }
}

async function removeProjectAttachments(...names) {
    await Promise.all(names.filter(isStoredProjectAttachment).map(name =>
        fs.promises.unlink(path.join(projectUploadDirectory, name)).catch(() => {})
    ));
}

function parseProjectMessages(value) {
    if (!value) return [];
    try {
        const messages = JSON.parse(value);
        return Array.isArray(messages) ? messages : [];
    } catch {
        return [];
    }
}

function projectProgressEntry(project) {
    return project.ProgressUpdatedAt ? [{
        ProjectCode: project.ProjectCode,
        ProgressPercent: project.ProgressPercent,
        ProjectStatus: project.ProjectStatus,
        UpdateNotes: project.ProgressNotes,
        created_at: project.ProgressUpdatedAt
    }] : [];
}

function projectConversationEntries(project) {
    return parseProjectMessages(project.ProjectMessages).map(entry => ({
        ...entry,
        ProjectCode: project.ProjectCode
    }));
}

async function appendProjectMessage(projectCode, senderRole, senderIdentifier, messageBody) {
    const connection = await db.getConnection();
    try {
        await connection.beginTransaction();
        const [[project]] = await connection.execute(
            'SELECT ProjectMessages FROM project WHERE ProjectCode = ? FOR UPDATE',
            [projectCode]
        );
        if (!project) {
            await connection.rollback();
            return false;
        }
        const messages = parseProjectMessages(project.ProjectMessages);
        messages.push({
            SenderRole: senderRole,
            SenderIdentifier: senderIdentifier,
            MessageBody: messageBody,
            created_at: new Date().toISOString()
        });
        await connection.execute(
            'UPDATE project SET ProjectMessages = ? WHERE ProjectCode = ?',
            [JSON.stringify(messages), projectCode]
        );
        await connection.commit();
        return true;
    } catch (error) {
        await connection.rollback();
        throw error;
    } finally {
        connection.release();
    }
}

async function notifyStudentProject(projectCode, senderIdentifier, messageBody) {
    try {
        await appendProjectMessage(projectCode, 'Administrator', senderIdentifier, messageBody);
    } catch (error) {
        console.error('STUDENT PROJECT NOTIFICATION ERROR:', error.message);
    }
}

// ===============================
// MIDDLEWARE
// ===============================

app.use(express.urlencoded({ extended: true }));
app.use(express.json({ limit: '30mb' }));

app.use(express.static(path.join(__dirname, 'public')));

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

app.use(session({
    secret: 'RP_FYP_PRIVATE_SESSION_SECRET_2026',
    resave: false,
    saveUninitialized: false,
    cookie: {
        httpOnly: true,
        secure: false,
        sameSite: 'lax',
        maxAge: 1000 * 60 * 60 * 2
    }
}));

// Make logged-in student available in EJS pages
app.use((req, res, next) => {
    res.locals.student = req.session.student || null;
    res.locals.staff = req.session.staff || null;
    next();
});

// ===============================
// AUTHENTICATION MIDDLEWARE
// ===============================

async function requireLogin(req, res, next) {
    if (!req.session.student) {
        return res.redirect('/login');
    }

    if (req.session.student.StudentOptionCode) {
        try {
            const [[activeOption]] = await db.execute(
                'SELECT OptionCode FROM `option` WHERE OptionCode = ? AND IsMusanzeOption = 1',
                [req.session.student.StudentOptionCode]
            );
            if (!activeOption) req.session.student.StudentOptionCode = null;
        } catch (error) {
            return next(error);
        }
    }

    if (!req.session.student.StudentOptionCode && !['/student/program-setup', '/logout'].includes(req.path)) {
        return res.redirect('/student/program-setup');
    }

    next();
}

function requireStaffRole(role) {
    return async (req, res, next) => {
        if (!req.session.staff || req.session.staff.role !== role) {
            return res.redirect(role === 'admin' ? '/admin/login' : '/supervisor/login');
        }
        if (role === 'supervisor') {
            try {
                const [[account]] = await db.execute(
                    'SELECT SupervisorIsActive FROM supervisor WHERE SupervisorEmail = ?',
                    [req.session.staff.email]
                );
                if (!account || Number(account.SupervisorIsActive) !== 1) {
                    return req.session.destroy(() => res.redirect('/supervisor/login?message=This%20account%20is%20deactivated.%20Contact%20the%20administrator.'));
                }
            } catch (error) {
                return next(error);
            }
        }
        next();
    };
}

function establishStaffSession(req, res, staff, destination) {
    req.session.regenerate((error) => {
        if (error) {
            console.error('STAFF SESSION ERROR:', error.message);
            return res.status(500).render('staff-login', {
                role: staff.role,
                error: 'Unable to start your session. Please try again.'
            });
        }

        req.session.staff = staff;
        req.session.save((saveError) => {
            if (saveError) {
                console.error('STAFF SESSION SAVE ERROR:', saveError.message);
                return res.status(500).render('staff-login', {
                    role: staff.role,
                    error: 'Unable to save your session. Please try again.'
                });
            }
            res.redirect(destination);
        });
    });
}

// ===============================
// HOME PAGE
// ===============================

app.get('/', (req, res) => {
    if (req.session.student) {
        return res.redirect('/projects');
    }

    res.redirect('/login');
});

// ===============================
// REGISTRATION PAGE
// ===============================

app.get('/register', async (req, res) => {
    if (req.session.student) {
        return res.redirect('/projects');
    }

    try {
        const [options] = await db.query('SELECT o.OptionCode, o.OptionName, o.DepartmentCode, d.DepartmentName FROM `option` o LEFT JOIN department d ON d.DepartmentCode = o.DepartmentCode WHERE o.IsMusanzeOption = 1 ORDER BY d.DepartmentName, o.OptionName');
        const [departments] = await db.query(`
            SELECT DISTINCT d.DepartmentCode, d.DepartmentName
            FROM department d JOIN \`option\` o ON o.DepartmentCode = d.DepartmentCode
            WHERE o.IsMusanzeOption = 1
            ORDER BY d.DepartmentName
        `);
        res.render('register', { error: null, success: null, old: {}, options, departments });
    } catch (error) {
        console.error('STUDENT REGISTRATION FORM ERROR:', error.message);
        res.status(500).send('Unable to load the student registration form.');
    }
});
// res.render('projects', {
//     ...result,
//     keyword,
//     error: null,
//     query: req.query
// });
// ===============================
// PROCESS REGISTRATION
// ===============================

app.post('/register', async (req, res) => {

    const {
        StudentRegNumber,
        StudentFirstName,
        StudentLastName,
        StudentGender,
        StudentEmail,
        StudentPhoneNumber,
        StudentDepartmentCode,
        StudentOptionCode,
        password,
        confirmPassword
    } = req.body;

    const old = {
        StudentRegNumber,
        StudentFirstName,
        StudentLastName,
        StudentGender,
        StudentEmail,
        StudentPhoneNumber,
        StudentDepartmentCode,
        StudentOptionCode
    };

    let options = [];
    let departments = [];
    const renderError = (status, error) => res.status(status).render('register', {
        error, success: null, old, options, departments
    });

    try {
        [options] = await db.query('SELECT o.OptionCode, o.OptionName, o.DepartmentCode, d.DepartmentName FROM `option` o LEFT JOIN department d ON d.DepartmentCode = o.DepartmentCode WHERE o.IsMusanzeOption = 1 ORDER BY d.DepartmentName, o.OptionName');
        [departments] = await db.query(`
            SELECT DISTINCT d.DepartmentCode, d.DepartmentName
            FROM department d JOIN \`option\` o ON o.DepartmentCode = d.DepartmentCode
            WHERE o.IsMusanzeOption = 1
            ORDER BY d.DepartmentName
        `);

        if (!options.length) {
            return renderError(400, 'Student registration is unavailable until the administrator configures a program option.');
        }
        const departmentCode = String(StudentDepartmentCode || '').trim();
        const selectedOption = options.find(option => option.OptionCode === String(StudentOptionCode || '').trim());
        if (!departmentCode || !departments.some(department => department.DepartmentCode === departmentCode)) {
            return renderError(400, 'Choose one of the available departments.');
        }
        if (!selectedOption || selectedOption.DepartmentCode !== departmentCode) {
            return renderError(400, 'Choose a program option that belongs to your selected department.');
        }

        if (
            !StudentRegNumber ||
            !StudentFirstName ||
            !StudentLastName ||
            !StudentEmail ||
            !StudentPhoneNumber ||
            !password ||
            !confirmPassword
        ) {
            return renderError(400, 'Please complete all required fields.');
        }

        if (password !== confirmPassword) {
            return renderError(400, 'Passwords do not match.');
        }

        if (password.length < 8) {
            return renderError(400, 'Password must contain at least 8 characters.');
        }

        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(StudentEmail.trim())) {
            return renderError(400, 'Please enter a valid email address.');
        }

        const hashedPassword = await bcrypt.hash(password, 12);

        const [existingStudents] = await db.execute(
            'SELECT * FROM Student WHERE StudentRegNumber = ?',
            [StudentRegNumber.trim()]
        );

        const existingStudent = existingStudents[0];

        if (existingStudent) {
            const sameProfile =
                String(existingStudent.StudentFirstName).trim().toLowerCase() === StudentFirstName.trim().toLowerCase() &&
                String(existingStudent.StudentLastName).trim().toLowerCase() === StudentLastName.trim().toLowerCase() &&
                String(existingStudent.StudentGender || '').trim().toLowerCase() === String(StudentGender || '').trim().toLowerCase() &&
                String(existingStudent.StudentEmail).trim().toLowerCase() === StudentEmail.trim().toLowerCase() &&
                String(existingStudent.StudentPhoneNumber).trim() === StudentPhoneNumber.trim();
            const hasUsablePassword =
                typeof existingStudent.StudentPassword === 'string' &&
                existingStudent.StudentPassword.startsWith('$2');
            const sameProgram = !existingStudent.StudentOptionCode || existingStudent.StudentOptionCode === StudentOptionCode.trim();

            if (sameProfile && sameProgram && !hasUsablePassword) {
                await db.execute(
                    'UPDATE Student SET StudentPassword = ?, StudentOptionCode = COALESCE(StudentOptionCode, ?) WHERE StudentRegNumber = ?',
                    [hashedPassword, StudentOptionCode.trim(), StudentRegNumber.trim()]
                );
                await db.execute(
                    'UPDATE Project SET OptionCode = ? WHERE StudentRegNumber = ?',
                    [StudentOptionCode.trim(), StudentRegNumber.trim()]
                );

                return res.redirect('/login?message=Account%20restored.%20You%20can%20now%20log%20in%20with%20your%20new%20password.');
            }

            return renderError(409, sameProfile && !sameProgram
                    ? 'This registration number is already associated with a different program.'
                    : sameProfile
                    ? 'This account is already registered. Please log in.'
                    : 'An account with this registration number already exists. Check the details and try again.');
        }

        const sql = `
            INSERT INTO Student (
                StudentRegNumber,
                StudentFirstName,
                StudentLastName,
                StudentGender,
                StudentEmail,
                StudentPhoneNumber,
                StudentOptionCode,
                StudentPassword
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `;

        await db.execute(sql, [
            StudentRegNumber.trim(),
            StudentFirstName.trim(),
            StudentLastName.trim(),
            StudentGender || null,
            StudentEmail.trim().toLowerCase(),
            StudentPhoneNumber.trim(),
            StudentOptionCode.trim(),
            hashedPassword
        ]);

        return res.redirect('/login?message=Account%20created%20successfully.%20You%20can%20now%20log%20in.');

    } catch (error) {

        console.error('REGISTRATION ERROR:', error.message);

        if (error.code === 'ER_DUP_ENTRY') {
            return renderError(409, 'Registration number, email or phone number already exists.');
        }

        return renderError(500, 'Registration failed. Please check your information and try again.');
    }
});

// ===============================
// LOGIN PAGE
// ===============================

app.get('/login', (req, res) => {
    res.render('login', {
        old: {},
        error: null,
        success: req.query.message || null
    });
});

// ===============================
// PROCESS LOGIN
// ===============================

app.post('/login', async (req, res) => {

    const { StudentRegNumber, password } = req.body;

    try {

        if (!StudentRegNumber || !password) {
            return res.status(400).render('login', {
                old: { StudentRegNumber: StudentRegNumber || '' },
                error: 'Enter your registration number and password.',
                success: null
            });
        }

        const [students] = await db.execute(
            `SELECT * FROM Student WHERE StudentRegNumber = ?`,
            [StudentRegNumber.trim()]
        );

        const foundStudent = students[0];

        if (!foundStudent) {
            return res.status(401).render('login', {
                old: { StudentRegNumber: StudentRegNumber || '' },
                error: 'Invalid registration number or password.',
                success: null
            });
        }

        if (
            typeof foundStudent.StudentPassword !== 'string' ||
            !foundStudent.StudentPassword.startsWith('$2')
        ) {
            return res.status(401).render('login', {
                old: { StudentRegNumber: StudentRegNumber || '' },
                error: 'This account password was stored incorrectly and must be reset by the portal administrator.',
                success: null
            });
        }

        const passwordMatch = await bcrypt.compare(
            password,
            foundStudent.StudentPassword
        );

        if (!passwordMatch) {
            return res.status(401).render('login', {
                old: { StudentRegNumber: StudentRegNumber || '' },
                error: 'Invalid registration number or password.',
                success: null
            });
        }

        const [[activeOption]] = await db.execute(
            'SELECT OptionCode FROM `option` WHERE OptionCode = ? AND IsMusanzeOption = 1',
            [foundStudent.StudentOptionCode]
        );
        const studentOptionCode = activeOption ? foundStudent.StudentOptionCode : null;

        req.session.regenerate((error) => {

            if (error) {
                console.error(error);

                return res.status(500).render('login', {
                    old: { StudentRegNumber: StudentRegNumber || '' },
                    error: 'Unable to start your session. Please try again.',
                    success: null
                });
            }

            req.session.student = {
                StudentRegNumber: foundStudent.StudentRegNumber,
                StudentFirstName: foundStudent.StudentFirstName,
                StudentLastName: foundStudent.StudentLastName,
                StudentEmail: foundStudent.StudentEmail,
                StudentOptionCode: studentOptionCode
            };

            req.session.save((saveError) => {

                if (saveError) {
                    console.error(saveError);

                    return res.status(500).render('login', {
                        old: { StudentRegNumber: StudentRegNumber || '' },
                        error: 'Unable to save your session.',
                        success: null
                    });
                }

                res.redirect(studentOptionCode ? '/projects' : '/student/program-setup');
            });
        });

    } catch (error) {

        console.error('LOGIN ERROR:', error.message);

        res.status(500).render('login', {
            old: { StudentRegNumber: StudentRegNumber || '' },
            error: 'Login failed. Please try again.',
            success: null
        });
    }
});

app.get('/student/program-setup', requireLogin, async (req, res) => {
    try {
        const [options] = await db.query('SELECT o.OptionCode, o.OptionName, o.DepartmentCode, d.DepartmentName FROM `option` o LEFT JOIN department d ON d.DepartmentCode = o.DepartmentCode WHERE o.IsMusanzeOption = 1 ORDER BY d.DepartmentName, o.OptionName');
        if (req.session.student.StudentOptionCode) return res.redirect('/projects');
        res.render('student-program-setup', { options, error: null });
    } catch (error) {
        console.error('STUDENT PROGRAM SETUP ERROR:', error.message);
        res.status(500).send('Unable to load program options.');
    }
});

app.post('/student/program-setup', requireLogin, async (req, res) => {
    const optionCode = String(req.body.StudentOptionCode || '').trim();
    let options = [];
    try {
        [options] = await db.query('SELECT o.OptionCode, o.OptionName, o.DepartmentCode, d.DepartmentName FROM `option` o LEFT JOIN department d ON d.DepartmentCode = o.DepartmentCode WHERE o.IsMusanzeOption = 1 ORDER BY d.DepartmentName, o.OptionName');
        if (!options.some(option => option.OptionCode === optionCode)) {
            return res.status(400).render('student-program-setup', { options, error: 'Choose a valid program option.' });
        }
        const studentRegNumber = req.session.student.StudentRegNumber;
        const [[student]] = await db.execute('SELECT StudentOptionCode FROM student WHERE StudentRegNumber = ?', [studentRegNumber]);
        if (!student) return res.status(404).render('student-program-setup', { options, error: 'Student account not found.' });
        if (student.StudentOptionCode && options.some(option => option.OptionCode === student.StudentOptionCode)) {
            if (student.StudentOptionCode !== optionCode) {
                return res.status(409).render('student-program-setup', { options, error: 'Your account already has an active program. Contact the administrator to change it.' });
            }
        } else {
            await db.execute(
                'UPDATE student SET StudentOptionCode = ? WHERE StudentRegNumber = ?',
                [optionCode, studentRegNumber]
            );
        }
        await db.execute('UPDATE project SET OptionCode = ? WHERE StudentRegNumber = ?', [optionCode, studentRegNumber]);
        req.session.student.StudentOptionCode = optionCode;
        req.session.save(error => {
            if (error) {
                console.error('STUDENT PROGRAM SESSION ERROR:', error.message);
                return res.status(500).render('student-program-setup', { options, error: 'Your program was saved, but your session could not be updated. Please sign in again.' });
            }
            res.redirect('/projects?message=Program%20saved%20to%20your%20account.');
        });
    } catch (error) {
        console.error('STUDENT PROGRAM SAVE ERROR:', error.message);
        res.status(500).render('student-program-setup', { options, error: 'Unable to save your program. Please try again.' });
    }
});

// ===============================
// LOGOUT
// ===============================

app.post('/logout', requireLogin, (req, res) => {

    req.session.destroy((error) => {

        if (error) {
            console.error('LOGOUT ERROR:', error.message);
            return res.status(500).send('Unable to sign out.');
        }

        res.clearCookie('connect.sid');
        res.redirect('/login?message=You have signed out successfully.');
    });
});

// ===============================
// STAFF ACCESS AND PROJECT OVERSIGHT
// ===============================

app.get('/admin/login', (req, res) => {
    if (req.session.staff?.role === 'admin') return res.redirect('/admin');
    res.render('staff-login', { role: 'admin', error: null, message: req.query.message || null });
});

app.post('/admin/login', (req, res) => {
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    if (email !== adminCredentials.email || password !== adminCredentials.password) {
        return res.status(401).render('staff-login', { role: 'admin', error: 'Email or password is incorrect.' });
    }
    establishStaffSession(req, res, {
        role: 'admin',
        email: adminCredentials.email,
        name: `${adminCredentials.firstName} ${adminCredentials.lastName}`
    }, '/admin');
});

app.get('/supervisor/login', (req, res) => {
    if (req.session.staff?.role === 'supervisor') return res.redirect('/supervisor');
    res.render('staff-login', { role: 'supervisor', error: null, message: req.query.message || null });
});

app.get('/supervisor/register', async (req, res) => {
    try {
        const [departments] = await db.query(`
            SELECT d.DepartmentCode, d.DepartmentName
            FROM department d
            WHERE d.DepartmentCode IN (${musanzeDepartmentSqlList})
            ORDER BY d.DepartmentName
        `, musanzeDepartmentCodes);
        res.render('supervisor-register', { error: null, old: {}, departments });
    } catch (error) {
        console.error('SUPERVISOR REGISTRATION FORM ERROR:', error.message);
        res.status(500).send('Unable to load supervisor registration.');
    }
});

app.post('/supervisor/register', async (req, res) => {
    const { firstName, lastName, email, phoneNumber, departmentCode, password, confirmPassword } = req.body;
    const old = { firstName, lastName, email, phoneNumber, departmentCode };
    let departments = [];
    const renderError = (status, error) => res.status(status).render('supervisor-register', { error, old, departments });
    try {
        [departments] = await db.query(`
            SELECT d.DepartmentCode, d.DepartmentName
            FROM department d
            WHERE d.DepartmentCode IN (${musanzeDepartmentSqlList})
            ORDER BY d.DepartmentName
        `, musanzeDepartmentCodes);
        if (!departments.length) return renderError(400, 'No departments are available. Ask the administrator to configure a department first.');
        if (!firstName?.trim() || !lastName?.trim() || !email?.trim() || !phoneNumber?.trim() || !departmentCode?.trim() || !password || !confirmPassword) {
            return renderError(400, 'Complete all required fields.');
        }
        if (!departments.some(department => department.DepartmentCode === departmentCode.trim())) return renderError(400, 'Choose a valid department.');
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
            return renderError(400, 'Enter a valid email address.');
        }
        if (password.length < 8) {
            return renderError(400, 'Password must contain at least 8 characters.');
        }
        if (password !== confirmPassword) {
            return renderError(400, 'Passwords do not match.');
        }
        const hashedPassword = await bcrypt.hash(password, 12);
        await db.execute(`
            INSERT INTO supervisor (
                SupervisorEmail, SupervisorFirstName, SupervisorLastName,
                SupervisorPhoneNumber, SupervisorDepartmentCode, SupervisorPassword
            ) VALUES (?, ?, ?, ?, ?, ?)
        `, [email.trim().toLowerCase(), firstName.trim(), lastName.trim(), phoneNumber.trim(), departmentCode.trim(), hashedPassword]);
        res.redirect('/supervisor/login?message=Supervisor%20account%20created.%20Please%20sign%20in.');
    } catch (error) {
        console.error('SUPERVISOR REGISTRATION ERROR:', error.message);
        const errorMessage = error.code === 'ER_DUP_ENTRY'
            ? 'A supervisor account already uses that email.'
            : 'Unable to create the supervisor account. Please try again.';
        renderError(error.code === 'ER_DUP_ENTRY' ? 409 : 500, errorMessage);
    }
});

app.post('/supervisor/login', async (req, res) => {
    try {
        const email = String(req.body.email || '').trim().toLowerCase();
        const password = String(req.body.password || '');
        const [supervisors] = await db.execute(
            'SELECT * FROM supervisor WHERE SupervisorEmail = ?',
            [email]
        );
        const supervisor = supervisors[0];
        if (supervisor && Number(supervisor.SupervisorIsActive) !== 1) {
            return res.status(403).render('staff-login', { role: 'supervisor', error: 'This account is deactivated. Contact the administrator.' });
        }
        const isDatabaseSupervisor = supervisor && String(supervisor.SupervisorPassword).startsWith('$2') && await bcrypt.compare(password, supervisor.SupervisorPassword);
        if (!supervisor || !isDatabaseSupervisor) {
            return res.status(401).render('staff-login', { role: 'supervisor', error: 'Email or password is incorrect.' });
        }
        establishStaffSession(req, res, {
            role: 'supervisor',
            email: supervisor.SupervisorEmail,
            name: `${supervisor.SupervisorFirstName} ${supervisor.SupervisorLastName}`
        }, '/supervisor');
    } catch (error) {
        console.error('SUPERVISOR LOGIN ERROR:', error.message);
        res.status(500).render('staff-login', { role: 'supervisor', error: 'Unable to sign in. Please try again.' });
    }
});

app.get('/admin', requireStaffRole('admin'), async (req, res) => {
    try {
        const [[{ students }]] = await db.query('SELECT COUNT(*) AS students FROM student');
        const [[{ projects }]] = await db.query('SELECT COUNT(*) AS projects FROM project');
        const [[{ pending }]] = await db.query("SELECT COUNT(*) AS pending FROM project WHERE ProjectStatus = 'Pending'");
        const [[{ supervisorsCount }]] = await db.query("SELECT COUNT(*) AS supervisorsCount FROM supervisor WHERE SupervisorIsActive = 1 AND SupervisorPassword LIKE '$2%'");
        res.render('admin-dashboard', {
            stats: { students, projects, pending, supervisors: supervisorsCount },
            message: req.query.message || null,
            error: null
        });
    } catch (error) {
        console.error('ADMIN DASHBOARD ERROR:', error.message);
        res.status(500).send('Unable to load the administrator dashboard.');
    }
});

app.get('/admin/students', requireStaffRole('admin'), async (req, res) => {
    try {
        const [students] = await db.query(`
            SELECT s.StudentRegNumber, s.StudentFirstName, s.StudentLastName,
                   s.StudentGender, s.StudentEmail, s.StudentPhoneNumber,
                   s.StudentOptionCode, o.OptionName, d.DepartmentName
            FROM student s
            LEFT JOIN \`option\` o ON o.OptionCode = s.StudentOptionCode
            LEFT JOIN department d ON d.DepartmentCode = o.DepartmentCode
            ORDER BY s.StudentLastName, s.StudentFirstName
        `);
        const [projects] = await db.query(`
            SELECT ProjectCode, ProjectName, ProjectStatus, StudentRegNumber
            FROM project WHERE StudentRegNumber IS NOT NULL
            ORDER BY created_at DESC
        `);
        const projectsByStudent = new Map();
        for (const project of projects) {
            if (!projectsByStudent.has(project.StudentRegNumber)) projectsByStudent.set(project.StudentRegNumber, []);
            projectsByStudent.get(project.StudentRegNumber).push(project);
        }
        students.forEach(student => {
            student.projects = projectsByStudent.get(student.StudentRegNumber) || [];
        });
        res.render('admin-students', { students, message: req.query.message || null });
    } catch (error) {
        console.error('ADMIN STUDENTS ERROR:', error.message);
        res.status(500).send('Unable to load student accounts.');
    }
});

app.get('/admin/students/:regNumber/view', requireStaffRole('admin'), async (req, res) => {
    try {
        const [[student]] = await db.execute(`
            SELECT s.StudentRegNumber, s.StudentFirstName, s.StudentLastName, s.StudentGender,
                   s.StudentEmail, s.StudentPhoneNumber, s.StudentOptionCode, o.OptionName,
                   d.DepartmentName
            FROM student s
            LEFT JOIN \`option\` o ON o.OptionCode = s.StudentOptionCode
            LEFT JOIN department d ON d.DepartmentCode = o.DepartmentCode
            WHERE s.StudentRegNumber = ?
        `, [req.params.regNumber]);
        if (!student) return res.status(404).send('Student account not found.');
        const [projects] = await db.execute(`
            SELECT p.ProjectCode, p.ProjectName, p.ProjectStatus, p.OptionCode, o.DepartmentCode,
                   p.ProjectDissertation, p.ProjectSourceCodes,
                   su.SupervisorEmail AS AssignedSupervisorEmail,
                   su.SupervisorFirstName, su.SupervisorLastName
            FROM project p LEFT JOIN \`option\` o ON o.OptionCode = p.OptionCode
            LEFT JOIN supervisor su ON su.ProjectCode = p.ProjectCode
            WHERE p.StudentRegNumber = ? ORDER BY p.created_at DESC
        `, [student.StudentRegNumber]);
        const [supervisors] = await db.execute(`
            SELECT SupervisorEmail, SupervisorFirstName, SupervisorLastName, SupervisorDepartmentCode
            FROM supervisor WHERE SupervisorIsActive = 1 AND SupervisorPassword LIKE '$2%'
            ORDER BY SupervisorLastName, SupervisorFirstName
        `);
        res.render('admin-student-view', { student, projects, supervisors, message: req.query.message || null });
    } catch (error) {
        console.error('ADMIN STUDENT DETAILS ERROR:', error.message);
        res.status(500).send('Unable to load student details.');
    }
});

app.get('/admin/students/:regNumber/edit', requireStaffRole('admin'), async (req, res) => {
    try {
        const [[student]] = await db.execute(`
            SELECT s.StudentRegNumber, s.StudentFirstName, s.StudentLastName, s.StudentGender,
                   s.StudentEmail, s.StudentPhoneNumber, s.StudentOptionCode, o.DepartmentCode
            FROM student s LEFT JOIN \`option\` o ON o.OptionCode = s.StudentOptionCode
            WHERE s.StudentRegNumber = ?
        `, [req.params.regNumber]);
        if (!student) return res.status(404).send('Student account not found.');
        const [options] = await db.query(`
            SELECT o.OptionCode, o.OptionName, o.DepartmentCode, d.DepartmentName
            FROM \`option\` o JOIN department d ON d.DepartmentCode = o.DepartmentCode
            WHERE o.IsMusanzeOption = 1 ORDER BY d.DepartmentName, o.OptionName
        `);
        const [departments] = await db.query(`
            SELECT DISTINCT d.DepartmentCode, d.DepartmentName
            FROM department d JOIN \`option\` o ON o.DepartmentCode = d.DepartmentCode
            WHERE o.IsMusanzeOption = 1 ORDER BY d.DepartmentName
        `);
        res.render('admin-student-edit', { student, options, departments, error: null });
    } catch (error) {
        console.error('ADMIN STUDENT EDIT FORM ERROR:', error.message);
        res.status(500).send('Unable to load the student edit form.');
    }
});

app.post('/admin/students/:regNumber/edit', requireStaffRole('admin'), async (req, res) => {
    const studentRegNumber = String(req.params.regNumber || '').trim();
    const student = {
        StudentRegNumber: studentRegNumber,
        StudentFirstName: String(req.body.StudentFirstName || '').trim(),
        StudentLastName: String(req.body.StudentLastName || '').trim(),
        StudentGender: String(req.body.StudentGender || '').trim(),
        StudentEmail: String(req.body.StudentEmail || '').trim().toLowerCase(),
        StudentPhoneNumber: String(req.body.StudentPhoneNumber || '').trim(),
        DepartmentCode: String(req.body.DepartmentCode || '').trim(),
        StudentOptionCode: String(req.body.StudentOptionCode || '').trim()
    };
    let options = [];
    let departments = [];
    const renderError = (status, error) => res.status(status).render('admin-student-edit', { student, options, departments, error });
    let connection;
    try {
        [options] = await db.query('SELECT OptionCode, OptionName, DepartmentCode FROM `option` WHERE IsMusanzeOption = 1 ORDER BY OptionName');
        [departments] = await db.query('SELECT DepartmentCode, DepartmentName FROM department WHERE DepartmentCode IN (' + musanzeDepartmentSqlList + ') ORDER BY DepartmentName', musanzeDepartmentCodes);
        if (!student.StudentFirstName || student.StudentFirstName.length > 100 || !student.StudentLastName || student.StudentLastName.length > 100 ||
            !student.StudentEmail || student.StudentEmail.length > 150 || !student.StudentPhoneNumber || student.StudentPhoneNumber.length > 20 ||
            !['Male', 'Female'].includes(student.StudentGender)) {
            return renderError(400, 'Complete each profile field with valid information.');
        }
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(student.StudentEmail)) return renderError(400, 'Enter a valid email address.');
        if (!departments.some(department => department.DepartmentCode === student.DepartmentCode) ||
            !options.some(option => option.OptionCode === student.StudentOptionCode && option.DepartmentCode === student.DepartmentCode)) {
            return renderError(400, 'Choose a program option belonging to the selected department.');
        }
        connection = await db.getConnection();
        await connection.beginTransaction();
        const [updated] = await connection.execute(`
            UPDATE student
            SET StudentFirstName = ?, StudentLastName = ?, StudentGender = ?, StudentEmail = ?,
                StudentPhoneNumber = ?, StudentOptionCode = ?
            WHERE StudentRegNumber = ?
        `, [student.StudentFirstName, student.StudentLastName, student.StudentGender, student.StudentEmail,
            student.StudentPhoneNumber, student.StudentOptionCode, studentRegNumber]);
        if (!updated.affectedRows) {
            await connection.rollback();
            return renderError(404, 'Student account not found.');
        }
        await connection.execute('UPDATE project SET OptionCode = ? WHERE StudentRegNumber = ?', [student.StudentOptionCode, studentRegNumber]);
        await connection.execute(`
            UPDATE supervisor su
            JOIN project p ON p.ProjectCode = su.ProjectCode
            JOIN \`option\` o ON o.OptionCode = p.OptionCode
            SET su.ProjectCode = NULL
            WHERE p.StudentRegNumber = ?
              AND (su.SupervisorDepartmentCode IS NULL OR su.SupervisorDepartmentCode <> o.DepartmentCode)
        `, [studentRegNumber]);
        await connection.commit();
        res.redirect(`/admin/students/${encodeURIComponent(studentRegNumber)}/view?message=${encodeURIComponent('Student account updated.')}`);
    } catch (error) {
        if (connection) await connection.rollback();
        console.error('ADMIN STUDENT UPDATE ERROR:', error.message);
        return renderError(error.code === 'ER_DUP_ENTRY' ? 409 : 500,
            error.code === 'ER_DUP_ENTRY' ? 'That email address or phone number is already used by another student.' : 'Unable to update this student account.');
    } finally {
        if (connection) connection.release();
    }
});

app.post('/admin/students/:regNumber/delete', requireStaffRole('admin'), async (req, res) => {
    const connection = await db.getConnection();
    try {
        await connection.beginTransaction();
        const [projects] = await connection.execute(
            'SELECT ProjectCode, ProjectMessages FROM project WHERE StudentRegNumber = ? FOR UPDATE',
            [req.params.regNumber]
        );
        for (const project of projects) {
            const messages = parseProjectMessages(project.ProjectMessages).map(message =>
                message.SenderRole === 'Student'
                    ? { ...message, SenderIdentifier: 'Former student' }
                    : message
            );
            await connection.execute('UPDATE project SET ProjectMessages = ? WHERE ProjectCode = ?', [JSON.stringify(messages), project.ProjectCode]);
        }
        const [result] = await connection.execute('DELETE FROM student WHERE StudentRegNumber = ?', [req.params.regNumber]);
        await connection.commit();
        const message = result.affectedRows
            ? 'Student account deleted. Project records were retained, unlinked, and the conversation sender was anonymized.'
            : 'Student account not found.';
        res.redirect(`/admin/students?message=${encodeURIComponent(message)}`);
    } catch (error) {
        await connection.rollback();
        console.error('ADMIN STUDENT DELETE ERROR:', error.message);
        res.status(500).send('Unable to delete this student account.');
    } finally {
        connection.release();
    }
});

app.get('/admin/proposals', requireStaffRole('admin'), async (req, res) => {
    try {
        const [projects] = await db.query(`
            SELECT p.*, s.StudentRegNumber, s.StudentFirstName, s.StudentLastName, s.StudentEmail,
                   o.OptionName, o.DepartmentCode, d.DepartmentName,
                   su.SupervisorEmail AS AssignedSupervisorEmail,
                   su.SupervisorFirstName, su.SupervisorLastName
            FROM project p
            LEFT JOIN student s ON s.StudentRegNumber = p.StudentRegNumber
            LEFT JOIN \`option\` o ON o.OptionCode = p.OptionCode
            LEFT JOIN department d ON d.DepartmentCode = o.DepartmentCode
            LEFT JOIN supervisor su ON su.ProjectCode = p.ProjectCode
                AND su.SupervisorIsActive = 1
                AND su.SupervisorPassword LIKE '$2%'
                AND su.SupervisorDepartmentCode = o.DepartmentCode
            WHERE p.ProjectStatus <> 'Rejected'
            ORDER BY CASE WHEN p.ProjectStatus = 'Pending' THEN 0 ELSE 1 END, p.created_at DESC
        `);
        const [supervisors] = await db.query(`
            SELECT su.SupervisorEmail, su.SupervisorFirstName, su.SupervisorLastName,
                   su.SupervisorDepartmentCode, d.DepartmentName
            FROM supervisor su
            LEFT JOIN department d ON d.DepartmentCode = su.SupervisorDepartmentCode
            WHERE su.SupervisorIsActive = 1 AND su.SupervisorPassword LIKE '$2%'
            ORDER BY su.SupervisorLastName, su.SupervisorFirstName
        `);
        const [[{ pending }]] = await db.query("SELECT COUNT(*) AS pending FROM project WHERE ProjectStatus = 'Pending'");
        res.render('admin-proposals', { projects, supervisors, pending, message: req.query.message || null });
    } catch (error) {
        console.error('ADMIN PROPOSALS ERROR:', error.message);
        res.status(500).send('Unable to load project proposals.');
    }
});

app.get('/admin/proposals/:id', requireStaffRole('admin'), async (req, res) => {
    const projectCode = Number(req.params.id);
    if (!Number.isSafeInteger(projectCode) || projectCode < 1) return res.status(400).send('Invalid project ID.');
    try {
        const [[project]] = await db.execute(`
            SELECT p.*, s.StudentRegNumber, s.StudentFirstName, s.StudentLastName, s.StudentEmail,
                   s.StudentPhoneNumber, o.OptionName, o.DepartmentCode, d.DepartmentName,
                   su.SupervisorEmail AS AssignedSupervisorEmail,
                   su.SupervisorFirstName, su.SupervisorLastName
            FROM project p
            LEFT JOIN student s ON s.StudentRegNumber = p.StudentRegNumber
            LEFT JOIN \`option\` o ON o.OptionCode = p.OptionCode
            LEFT JOIN department d ON d.DepartmentCode = o.DepartmentCode
            LEFT JOIN supervisor su ON su.ProjectCode = p.ProjectCode
            WHERE p.ProjectCode = ?
        `, [projectCode]);
        if (!project) return res.status(404).send('Proposal not found.');
        const [supervisors] = await db.execute(`
            SELECT SupervisorEmail, SupervisorFirstName, SupervisorLastName, SupervisorDepartmentCode
            FROM supervisor WHERE SupervisorIsActive = 1 AND SupervisorPassword LIKE '$2%' AND SupervisorDepartmentCode = ?
            ORDER BY SupervisorLastName, SupervisorFirstName
        `, [project.DepartmentCode]);
        res.render('admin-proposal-view', { project, supervisors, message: req.query.message || null, error: req.query.error || null });
    } catch (error) {
        console.error('ADMIN PROPOSAL DETAILS ERROR:', error.message);
        res.status(500).send('Unable to load proposal details.');
    }
});

app.get('/admin/projects/:id/attachments/:kind', requireStaffRole('admin'), async (req, res) => {
    const projectCode = Number(req.params.id);
    if (!Number.isSafeInteger(projectCode) || projectCode < 1 || !['dissertation', 'source'].includes(req.params.kind)) {
        return res.status(400).send('Invalid attachment request.');
    }
    try {
        const [[project]] = await db.execute(
            'SELECT ProjectCode, ProjectDissertation, ProjectSourceCodes FROM project WHERE ProjectCode = ?',
            [projectCode]
        );
        const attachment = req.params.kind === 'dissertation' ? project?.ProjectDissertation : project?.ProjectSourceCodes;
        if (!attachment) return res.status(404).send('Attachment not found.');
        if (!isStoredProjectAttachment(attachment)) {
            if (/^https?:\/\//i.test(attachment)) return res.redirect(attachment);
            return res.status(404).send('Attachment not found.');
        }
        const downloadName = `project-${projectCode}-${req.params.kind}${path.extname(attachment)}`;
        return res.download(path.join(projectUploadDirectory, path.basename(attachment)), downloadName, error => {
            if (error && !res.headersSent) res.status(404).send('Attachment file is unavailable.');
        });
    } catch (error) {
        console.error('ADMIN PROJECT ATTACHMENT ERROR:', error.message);
        res.status(500).send('Unable to download this attachment.');
    }
});

app.get('/admin/academics', requireStaffRole('admin'), (req, res) => res.redirect('/admin/students'));

app.get('/admin/staff', requireStaffRole('admin'), async (req, res) => {
    try {
        const [supervisors] = await db.query(`
            SELECT su.SupervisorEmail, su.SupervisorFirstName, su.SupervisorLastName, su.SupervisorPhoneNumber,
                   su.SupervisorDepartmentCode, su.SupervisorIsActive, d.DepartmentName, su.ProjectCode,
                   p.ProjectName AS AssignedProjectName, p.ProjectStatus AS AssignedProjectStatus,
                   CASE WHEN su.SupervisorIsActive = 0 THEN 'Deactivated' WHEN su.SupervisorPassword LIKE '$2%' THEN 'Active' ELSE 'Password reset required' END AS AccountStatus
            FROM supervisor su
            LEFT JOIN project p ON p.ProjectCode = su.ProjectCode
            LEFT JOIN department d ON d.DepartmentCode = su.SupervisorDepartmentCode
            ORDER BY su.SupervisorLastName, su.SupervisorFirstName
        `);
        const [departments] = await db.query(`
            SELECT d.DepartmentCode, d.DepartmentName
            FROM department d
            WHERE d.DepartmentCode IN (${musanzeDepartmentSqlList})
            ORDER BY d.DepartmentName
        `, musanzeDepartmentCodes);
        const [[{ pending }]] = await db.query("SELECT COUNT(*) AS pending FROM project WHERE ProjectStatus = 'Pending'");
        res.render('admin-supervisors', { supervisors, departments, pending, message: req.query.message || null });
    } catch (error) {
        console.error('ADMIN STAFF ERROR:', error.message);
        res.status(500).send('Unable to load staff accounts.');
    }
});

app.post('/admin/staff/:email/status', requireStaffRole('admin'), async (req, res) => {
    const email = String(req.params.email || '').trim().toLowerCase();
    const active = req.body.status === 'activate' ? 1 : req.body.status === 'deactivate' ? 0 : null;
    if (active === null) return res.status(400).send('Choose activate or deactivate.');
    try {
        const [result] = await db.execute(
            active
                ? 'UPDATE supervisor SET SupervisorIsActive = 1 WHERE SupervisorEmail = ?'
                : 'UPDATE supervisor SET SupervisorIsActive = 0, ProjectCode = NULL WHERE SupervisorEmail = ?',
            [email]
        );
        const message = !result.affectedRows ? 'Staff account not found.' : active
            ? 'Staff account activated. The supervisor can sign in again.'
            : 'Staff account deactivated and any assigned project is now unassigned.';
        res.redirect(`/admin/staff?message=${encodeURIComponent(message)}`);
    } catch (error) {
        console.error('STAFF ACCOUNT STATUS ERROR:', error.message);
        res.status(500).send('Unable to update this staff account.');
    }
});

app.get('/admin/staff/:email/view', requireStaffRole('admin'), async (req, res) => {
    try {
        const [[supervisor]] = await db.execute(`
            SELECT su.SupervisorEmail, su.SupervisorFirstName, su.SupervisorLastName,
                   su.SupervisorPhoneNumber, su.SupervisorDepartmentCode, d.DepartmentName,
                   su.ProjectCode, su.SupervisorIsActive, p.ProjectName AS AssignedProjectName,
                   p.ProjectStatus AS AssignedProjectStatus,
                   CASE WHEN su.SupervisorIsActive = 0 THEN 'Deactivated' WHEN su.SupervisorPassword LIKE '$2%' THEN 'Active' ELSE 'Password reset required' END AS AccountStatus
            FROM supervisor su
            LEFT JOIN department d ON d.DepartmentCode = su.SupervisorDepartmentCode
            LEFT JOIN project p ON p.ProjectCode = su.ProjectCode
            WHERE su.SupervisorEmail = ?
        `, [req.params.email]);
        if (!supervisor) return res.status(404).send('Staff account not found.');
        res.render('admin-staff-view', { supervisor, message: req.query.message || null });
    } catch (error) {
        console.error('ADMIN STAFF DETAILS ERROR:', error.message);
        res.status(500).send('Unable to load staff details.');
    }
});

app.get('/admin/staff/:email/edit', requireStaffRole('admin'), async (req, res) => {
    try {
        const [[supervisor]] = await db.execute(`
            SELECT SupervisorEmail, SupervisorFirstName, SupervisorLastName,
                   SupervisorPhoneNumber, SupervisorDepartmentCode
            FROM supervisor WHERE SupervisorEmail = ?
        `, [req.params.email]);
        if (!supervisor) return res.status(404).send('Staff account not found.');
        const [departments] = await db.query(
            'SELECT DepartmentCode, DepartmentName FROM department WHERE DepartmentCode IN (' + musanzeDepartmentSqlList + ') ORDER BY DepartmentName',
            musanzeDepartmentCodes
        );
        res.render('admin-staff-edit', { supervisor, departments, error: null });
    } catch (error) {
        console.error('ADMIN STAFF EDIT FORM ERROR:', error.message);
        res.status(500).send('Unable to load the staff edit form.');
    }
});

app.post('/admin/staff/:email/edit', requireStaffRole('admin'), async (req, res) => {
    const previousEmail = String(req.params.email || '').trim().toLowerCase();
    const supervisor = {
        SupervisorEmail: String(req.body.SupervisorEmail || '').trim().toLowerCase(),
        SupervisorFirstName: String(req.body.SupervisorFirstName || '').trim(),
        SupervisorLastName: String(req.body.SupervisorLastName || '').trim(),
        SupervisorPhoneNumber: String(req.body.SupervisorPhoneNumber || '').trim(),
        SupervisorDepartmentCode: String(req.body.SupervisorDepartmentCode || '').trim()
    };
    let departments = [];
    const renderError = (status, error) => res.status(status).render('admin-staff-edit', { supervisor, departments, error });
    try {
        [departments] = await db.query(
            'SELECT DepartmentCode, DepartmentName FROM department WHERE DepartmentCode IN (' + musanzeDepartmentSqlList + ') ORDER BY DepartmentName',
            musanzeDepartmentCodes
        );
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(supervisor.SupervisorEmail) || supervisor.SupervisorEmail.length > 150 ||
            !supervisor.SupervisorFirstName || supervisor.SupervisorFirstName.length > 100 ||
            !supervisor.SupervisorLastName || supervisor.SupervisorLastName.length > 100 ||
            !supervisor.SupervisorPhoneNumber || supervisor.SupervisorPhoneNumber.length > 20) {
            return renderError(400, 'Complete all fields and enter a valid email address.');
        }
        if (!departments.some(department => department.DepartmentCode === supervisor.SupervisorDepartmentCode)) {
            return renderError(400, 'Choose a valid department.');
        }
        const connection = await db.getConnection();
        try {
            await connection.beginTransaction();
            const [[assignment]] = await connection.execute(`
                SELECT p.ProjectCode, o.DepartmentCode
                FROM supervisor su LEFT JOIN project p ON p.ProjectCode = su.ProjectCode
                LEFT JOIN \`option\` o ON o.OptionCode = p.OptionCode
                WHERE su.SupervisorEmail = ? FOR UPDATE
            `, [previousEmail]);
            if (!assignment) {
                await connection.rollback();
                return renderError(404, 'Staff account not found.');
            }
            await connection.execute(`
                UPDATE supervisor
                SET SupervisorEmail = ?, SupervisorFirstName = ?, SupervisorLastName = ?,
                    SupervisorPhoneNumber = ?, SupervisorDepartmentCode = ?
                WHERE SupervisorEmail = ?
            `, [supervisor.SupervisorEmail, supervisor.SupervisorFirstName, supervisor.SupervisorLastName,
                supervisor.SupervisorPhoneNumber, supervisor.SupervisorDepartmentCode, previousEmail]);
            if (assignment.ProjectCode && assignment.DepartmentCode !== supervisor.SupervisorDepartmentCode) {
                await connection.execute('UPDATE supervisor SET ProjectCode = NULL WHERE SupervisorEmail = ?', [supervisor.SupervisorEmail]);
            }
            await connection.commit();
        } catch (error) {
            await connection.rollback();
            throw error;
        } finally {
            connection.release();
        }
        res.redirect(`/admin/staff/${encodeURIComponent(supervisor.SupervisorEmail)}/view?message=${encodeURIComponent('Staff account updated.')}`);
    } catch (error) {
        console.error('ADMIN STAFF UPDATE ERROR:', error.message);
        return renderError(error.code === 'ER_DUP_ENTRY' ? 409 : 500,
            error.code === 'ER_DUP_ENTRY' ? 'Another staff account already uses that email.' : 'Unable to update this staff account.');
    }
});

app.post('/admin/staff/:email/delete', requireStaffRole('admin'), async (req, res) => {
    const connection = await db.getConnection();
    try {
        await connection.beginTransaction();
        const [projects] = await connection.execute(
            'SELECT ProjectCode, ProjectMessages FROM project WHERE LOCATE(?, ProjectMessages) > 0 FOR UPDATE',
            [req.params.email]
        );
        for (const project of projects) {
            const messages = parseProjectMessages(project.ProjectMessages).map(message =>
                message.SenderRole === 'Supervisor' && message.SenderIdentifier === req.params.email
                    ? { ...message, SenderIdentifier: 'Former supervisor' }
                    : message
            );
            await connection.execute('UPDATE project SET ProjectMessages = ? WHERE ProjectCode = ?', [JSON.stringify(messages), project.ProjectCode]);
        }
        const [result] = await connection.execute('DELETE FROM supervisor WHERE SupervisorEmail = ?', [req.params.email]);
        await connection.commit();
        const message = result.affectedRows
            ? 'Staff account deleted. Any assigned project remains unassigned and conversation sender references were anonymized.'
            : 'Staff account not found.';
        res.redirect(`/admin/staff?message=${encodeURIComponent(message)}`);
    } catch (error) {
        await connection.rollback();
        console.error('ADMIN STAFF DELETE ERROR:', error.message);
        res.status(500).send('Unable to delete this staff account.');
    } finally {
        connection.release();
    }
});

app.get('/admin/supervisors', requireStaffRole('admin'), (req, res) => res.redirect('/admin/staff'));

app.post('/admin/supervisors/department', requireStaffRole('admin'), async (req, res) => {
    const email = String(req.body.supervisorEmail || '').trim().toLowerCase();
    const departmentCode = String(req.body.departmentCode || '').trim();
    try {
        const [[supervisor]] = await db.execute(
            "SELECT SupervisorEmail FROM supervisor WHERE SupervisorEmail = ? AND SupervisorIsActive = 1 AND SupervisorPassword LIKE '$2%'",
            [email]
        );
        const [[department]] = await db.execute(
            `SELECT DepartmentCode FROM department WHERE DepartmentCode = ? AND DepartmentCode IN (${musanzeDepartmentSqlList})`,
            [departmentCode, ...musanzeDepartmentCodes]
        );
        if (!supervisor || !department) return res.redirect('/admin/staff?message=Choose%20a%20registered%20supervisor%20and%20valid%20department.');
        await db.execute(
            'UPDATE supervisor SET SupervisorDepartmentCode = ? WHERE SupervisorEmail = ?',
            [departmentCode, email]
        );
        res.redirect('/admin/staff?message=Supervisor%20department%20saved.');
    } catch (error) {
        console.error('SUPERVISOR DEPARTMENT SAVE ERROR:', error.message);
        res.status(500).send('Unable to save the supervisor department.');
    }
});

app.post('/admin/projects/:id/review', requireStaffRole('admin'), async (req, res) => {
    const projectId = Number(req.params.id);
    const status = req.body.status;
    const comment = String(req.body.comment || '').trim();
    const supervisorEmail = String(req.body.supervisorEmail || '').trim().toLowerCase();
    if (!Number.isSafeInteger(projectId) || projectId < 1 || !['Feedback', 'Approved', 'Rejected'].includes(status)) {
        return res.status(400).send('Invalid review request.');
    }
    if (comment.length > 4000) return res.status(400).send('Feedback must be no more than 4000 characters.');
    if (status === 'Feedback' && !comment) return res.status(400).send('Write feedback before sending it to the student.');
    if (status === 'Approved' && !supervisorEmail) {
        return res.redirect(`/admin/proposals/${projectId}?error=${encodeURIComponent('Choose a supervisor before approving this proposal.')}`);
    }
    try {
        if (status === 'Feedback') {
            const [result] = await db.execute(
                "UPDATE project SET ReviewComment = ? WHERE ProjectCode = ? AND COALESCE(ProjectStatus, 'Pending') <> 'Rejected'",
                [comment, projectId]
            );
            const message = result.affectedRows ? 'Feedback sent to the student.' : 'This proposal was not found or has been rejected.';
            if (result.affectedRows) await notifyStudentProject(projectId, req.session.staff.email, `Administrator feedback: ${comment}`);
            return res.redirect(`/admin/proposals/${projectId}?message=${encodeURIComponent(message)}`);
        }
        const connection = await db.getConnection();
        try {
            await connection.beginTransaction();
            const [[project]] = await connection.execute(`
                SELECT p.ProjectStatus, o.DepartmentCode FROM project p
                LEFT JOIN \`option\` o ON o.OptionCode = p.OptionCode
                WHERE p.ProjectCode = ? FOR UPDATE
            `, [projectId]);
            if (!project || project.ProjectStatus !== 'Pending') {
                await connection.rollback();
                return res.redirect(`/admin/proposals/${projectId}?error=${encodeURIComponent('This proposal has already been reviewed or could not be found.')}`);
            }
            if (status === 'Approved') {
                const [[supervisor]] = await connection.execute(`
                    SELECT SupervisorEmail FROM supervisor
                    WHERE SupervisorEmail = ? AND SupervisorIsActive = 1
                      AND SupervisorPassword LIKE '$2%' AND SupervisorDepartmentCode = ?
                `, [supervisorEmail, project.DepartmentCode]);
                if (!supervisor) {
                    await connection.rollback();
                    return res.redirect(`/admin/proposals/${projectId}?error=${encodeURIComponent('Choose an active supervisor from the project department.')}`);
                }
            }
            const [result] = await connection.execute(
                'UPDATE project SET ProjectStatus = ?, ReviewComment = COALESCE(?, ReviewComment) WHERE ProjectCode = ? AND ProjectStatus = \'Pending\'',
                [status, comment || null, projectId]
            );
            if (!result.affectedRows) {
                await connection.rollback();
                return res.redirect(`/admin/proposals/${projectId}?error=${encodeURIComponent('This proposal has already been reviewed.')}`);
            }
            if (status === 'Approved') {
                await connection.execute('UPDATE supervisor SET ProjectCode = NULL WHERE ProjectCode = ?', [projectId]);
                await connection.execute('UPDATE supervisor SET ProjectCode = ? WHERE SupervisorEmail = ?', [projectId, supervisorEmail]);
            }
            await connection.commit();
        } catch (transactionError) {
            await connection.rollback();
            throw transactionError;
        } finally {
            connection.release();
        }
        const message = status === 'Approved' && supervisorEmail
            ? 'Proposal approved and supervisor assigned.'
            : `Proposal ${status.toLowerCase()}.`;
        const assignedSupervisorText = status === 'Approved' && supervisorEmail ? ' A supervisor has also been assigned.' : '';
        await notifyStudentProject(projectId, req.session.staff.email, `Your proposal was ${status.toLowerCase()}.${assignedSupervisorText}${comment ? ` Administrator feedback: ${comment}` : ''}`);
        res.redirect(`/admin/proposals/${projectId}?message=${encodeURIComponent(message)}`);
    } catch (error) {
        console.error('PROJECT REVIEW ERROR:', error.message);
        res.status(500).send('Unable to save the project review.');
    }
});

app.post('/admin/projects/:id/feedback', requireStaffRole('admin'), async (req, res) => {
    const projectId = Number(req.params.id);
    const comment = String(req.body.comment || '').trim();
    if (!Number.isSafeInteger(projectId) || projectId < 1 || !comment || comment.length > 4000) {
        return res.status(400).send('Enter feedback of no more than 4000 characters.');
    }
    try {
        const [result] = await db.execute(
            "UPDATE project SET ReviewComment = ? WHERE ProjectCode = ? AND COALESCE(ProjectStatus, 'Pending') <> 'Rejected'",
            [comment, projectId]
        );
        if (!result.affectedRows) return res.status(404).send('Proposal not found or already rejected.');
        await notifyStudentProject(projectId, req.session.staff.email, `Administrator feedback: ${comment}`);
        res.redirect(`/admin/proposals/${projectId}?message=${encodeURIComponent('Feedback sent to the student.')}`);
    } catch (error) {
        console.error('PROJECT FEEDBACK ERROR:', error.message);
        res.status(500).send('Unable to send proposal feedback.');
    }
});

app.post('/admin/projects/:id/assign', requireStaffRole('admin'), async (req, res) => {
    const projectId = Number(req.params.id);
    const email = String(req.body.supervisorEmail || '').trim().toLowerCase();
    if (!Number.isSafeInteger(projectId) || projectId < 1) return res.status(400).send('Invalid project ID.');
    try {
        const [[project]] = await db.execute(
            `SELECT p.ProjectStatus, o.DepartmentCode
             FROM project p LEFT JOIN \`option\` o ON o.OptionCode = p.OptionCode
             WHERE p.ProjectCode = ? AND p.ProjectStatus IN ('Approved', 'In Progress', 'Completed')`,
            [projectId]
        );
        if (!project) return res.redirect('/admin/proposals?message=Approve%20the%20proposal%20before%20assigning%20a%20supervisor.');
        if (email) {
            const [supervisors] = await db.execute(`
                SELECT su.SupervisorEmail, su.SupervisorFirstName, su.SupervisorLastName
                FROM supervisor su
                JOIN department d ON d.DepartmentCode = su.SupervisorDepartmentCode
                WHERE su.SupervisorEmail = ?
                  AND su.SupervisorIsActive = 1
                  AND su.SupervisorPassword LIKE '$2%'
                  AND d.DepartmentCode = ?
            `, [email, project.DepartmentCode]);
            if (!supervisors.length) {
                return res.redirect(`/admin/proposals?message=${encodeURIComponent("Choose a registered supervisor associated with this student's program.")}`);
            }
            var selectedSupervisor = supervisors[0];
        }
        const connection = await db.getConnection();
        try {
            await connection.beginTransaction();
            await connection.execute('UPDATE supervisor SET ProjectCode = NULL WHERE ProjectCode = ?', [projectId]);
            if (email) {
                await connection.execute('UPDATE supervisor SET ProjectCode = ? WHERE SupervisorEmail = ?', [projectId, email]);
            }
            await connection.commit();
        } catch (transactionError) {
            await connection.rollback();
            throw transactionError;
        } finally {
            connection.release();
        }
        await notifyStudentProject(projectId, req.session.staff.email, email
            ? `Your supervisor assignment was updated to ${selectedSupervisor.SupervisorFirstName} ${selectedSupervisor.SupervisorLastName}.`
            : 'Your supervisor assignment was cleared by the administrator.');
        const returnTo = String(req.body.returnTo || '');
        const redirectTo = /^\/admin\/students\/[A-Za-z0-9_-]+\/view$/.test(returnTo)
            ? returnTo
            : `/admin/proposals/${projectId}`;
        res.redirect(`${redirectTo}?message=${encodeURIComponent(email ? 'Supervisor assignment updated.' : 'Supervisor assignment cleared.')}`);
    } catch (error) {
        console.error('SUPERVISOR ASSIGNMENT ERROR:', error.message);
        res.status(500).send('Unable to assign the supervisor.');
    }
});

app.post('/admin/logout', requireStaffRole('admin'), (req, res) => {
    req.session.destroy(() => res.redirect('/admin/login'));
});

app.get('/supervisor', requireStaffRole('supervisor'), async (req, res) => {
    try {
        const [projects] = await db.execute(`
            SELECT p.*, s.StudentFirstName, s.StudentLastName, s.StudentEmail
            FROM project p
            LEFT JOIN student s ON s.StudentRegNumber = p.StudentRegNumber
            JOIN supervisor assigned ON assigned.ProjectCode = p.ProjectCode
            WHERE assigned.SupervisorEmail = ?
            ORDER BY p.updated_at DESC
        `, [req.session.staff.email]);
        const updates = projects.flatMap(projectProgressEntry);
        const messages = projects.flatMap(projectConversationEntries);
        const [[department]] = await db.execute(`
            SELECT d.DepartmentName
            FROM supervisor su
            LEFT JOIN department d ON d.DepartmentCode = su.SupervisorDepartmentCode
            WHERE su.SupervisorEmail = ?
        `, [req.session.staff.email]);
        res.render('supervisor-dashboard', { projects, updates, messages, department, message: req.query.message || null });
    } catch (error) {
        console.error('SUPERVISOR DASHBOARD ERROR:', error.message);
        res.status(500).send('Unable to load the supervisor dashboard.');
    }
});

app.get('/supervisor/profile', requireStaffRole('supervisor'), async (req, res) => {
    try {
        const [[supervisor]] = await db.execute(`
            SELECT su.SupervisorEmail, su.SupervisorFirstName, su.SupervisorLastName,
                   su.SupervisorPhoneNumber, d.DepartmentName
            FROM supervisor su LEFT JOIN department d ON d.DepartmentCode = su.SupervisorDepartmentCode
            WHERE su.SupervisorEmail = ?
        `, [req.session.staff.email]);
        if (!supervisor) return res.status(404).send('Supervisor account not found.');
        res.render('supervisor-profile', { supervisor, error: req.query.error || null, message: req.query.message || null });
    } catch (error) {
        console.error('SUPERVISOR PROFILE LOAD ERROR:', error.message);
        res.status(500).send('Unable to load the supervisor profile.');
    }
});

app.post('/supervisor/profile', requireStaffRole('supervisor'), async (req, res) => {
    const profile = {
        SupervisorFirstName: String(req.body.SupervisorFirstName || '').trim(),
        SupervisorLastName: String(req.body.SupervisorLastName || '').trim(),
        SupervisorPhoneNumber: String(req.body.SupervisorPhoneNumber || '').trim()
    };
    if (!profile.SupervisorFirstName || profile.SupervisorFirstName.length > 100 || !profile.SupervisorLastName || profile.SupervisorLastName.length > 100 || !profile.SupervisorPhoneNumber || profile.SupervisorPhoneNumber.length > 20) {
        return res.redirect('/supervisor/profile?error=' + encodeURIComponent('Enter valid first name, last name, and phone details.'));
    }
    try {
        await db.execute(`
            UPDATE supervisor SET SupervisorFirstName = ?, SupervisorLastName = ?, SupervisorPhoneNumber = ?
            WHERE SupervisorEmail = ?
        `, [profile.SupervisorFirstName, profile.SupervisorLastName, profile.SupervisorPhoneNumber, req.session.staff.email]);
        req.session.staff.name = `${profile.SupervisorFirstName} ${profile.SupervisorLastName}`;
        res.redirect('/supervisor/profile?message=' + encodeURIComponent('Profile updated successfully.'));
    } catch (error) {
        console.error('SUPERVISOR PROFILE UPDATE ERROR:', error.message);
        res.redirect('/supervisor/profile?error=' + encodeURIComponent(error.code === 'ER_DUP_ENTRY' ? 'That phone number is already used by another account.' : 'Unable to update the profile.'));
    }
});

app.post('/supervisor/profile/password', requireStaffRole('supervisor'), async (req, res) => {
    const currentPassword = String(req.body.currentPassword || '');
    const newPassword = String(req.body.newPassword || '');
    const confirmPassword = String(req.body.confirmPassword || '');
    if (newPassword.length < 8 || newPassword.length > 128 || newPassword !== confirmPassword) {
        return res.redirect('/supervisor/profile?error=' + encodeURIComponent('Use a new password of at least 8 characters and enter it the same way twice.'));
    }
    try {
        const [[account]] = await db.execute('SELECT SupervisorPassword FROM supervisor WHERE SupervisorEmail = ?', [req.session.staff.email]);
        if (!account || !await bcrypt.compare(currentPassword, account.SupervisorPassword)) {
            return res.redirect('/supervisor/profile?error=' + encodeURIComponent('Current password is incorrect.'));
        }
        const passwordHash = await bcrypt.hash(newPassword, 12);
        await db.execute('UPDATE supervisor SET SupervisorPassword = ? WHERE SupervisorEmail = ?', [passwordHash, req.session.staff.email]);
        res.redirect('/supervisor/profile?message=' + encodeURIComponent('Password changed successfully.'));
    } catch (error) {
        console.error('SUPERVISOR PASSWORD CHANGE ERROR:', error.message);
        res.redirect('/supervisor/profile?error=' + encodeURIComponent('Unable to change the password.'));
    }
});

app.post('/supervisor/projects/:id/progress', requireStaffRole('supervisor'), async (req, res) => {
    const projectId = Number(req.params.id);
    const progress = Number(req.body.progress);
    let status = req.body.status;
    const notes = String(req.body.notes || '').trim();
    if (!Number.isSafeInteger(projectId) || projectId < 1 || !Number.isInteger(progress) || progress < 0 || progress > 100 || !['Approved', 'In Progress', 'Completed'].includes(status)) {
        return res.status(400).send('Enter a valid progress percentage and project status.');
    }
    if (progress === 100) status = 'Completed';
    else if (progress > 0 && status === 'Approved') status = 'In Progress';
    if (status === 'Completed') {
        // A completed project must reflect full progress.
        if (progress !== 100) return res.status(400).send('Set progress to 100% before completing a project.');
    }
    const connection = await db.getConnection();
    try {
        await connection.beginTransaction();
        const [projects] = await connection.execute(
            `SELECT p.ProjectStatus FROM project p
             JOIN supervisor assigned ON assigned.ProjectCode = p.ProjectCode
             WHERE p.ProjectCode = ? AND assigned.SupervisorEmail = ? FOR UPDATE`,
            [projectId, req.session.staff.email]
        );
        if (!projects.length || !['Approved', 'In Progress'].includes(projects[0].ProjectStatus)) {
            await connection.rollback();
            return res.status(403).send('This project is not assigned to you or is no longer active.');
        }
        await connection.execute(
            'UPDATE project SET ProjectStatus = ?, ProgressPercent = ?, ProgressNotes = ?, ProgressUpdatedAt = NOW() WHERE ProjectCode = ?',
            [status, progress, notes || null, projectId]
        );
        await connection.commit();
        res.redirect(`/supervisor?message=${encodeURIComponent('Project progress updated.')}`);
    } catch (error) {
        await connection.rollback();
        console.error('PROJECT PROGRESS ERROR:', error.message);
        res.status(500).send('Unable to save project progress.');
    } finally {
        connection.release();
    }
});

app.post('/supervisor/logout', requireStaffRole('supervisor'), (req, res) => {
    req.session.destroy(() => res.redirect('/supervisor/login'));
});

const projectSearchFields = [
    'p.ProjectName',
    'p.ProjectProblems',
    'p.ProjectSolutions',
    'p.ProjectAbstract',
    'p.ProjectDissertation',
    'p.ProjectSourceCodes',
    'o.OptionName',
    'd.DepartmentName',
    'CAST(p.ProjectCode AS CHAR)',
    'CAST(p.ProjectStatus AS CHAR)',
    'CAST(p.created_at AS CHAR)',
    'CAST(p.updated_at AS CHAR)',
    's.StudentRegNumber',
    's.StudentFirstName',
    's.StudentLastName'
];

function buildProjectSearchCondition(keyword) {
    if (!keyword) return { sql: '', values: [] };
    return {
        sql: ` AND (${projectSearchFields.map(field => `COALESCE(${field}, '') LIKE ?`).join(' OR ')})`,
        values: projectSearchFields.map(() => `%${keyword}%`)
    };
}

async function getDiscoverPage(keyword, requestedPage) {
    const limit = 8;
    const search = buildProjectSearchCondition(keyword);
    const where = `WHERE p.ProjectStatus IN ('Approved', 'In Progress', 'Completed')${search.sql}`;
    const from = `FROM project p
        JOIN \`option\` o ON o.OptionCode = p.OptionCode
        LEFT JOIN department d ON d.DepartmentCode = o.DepartmentCode
        LEFT JOIN student s ON s.StudentRegNumber = p.StudentRegNumber`;
    const params = [...search.values];
    const [counts] = await db.execute(`SELECT COUNT(*) AS total ${from} ${where}`, params);
    const total = counts[0].total;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const page = Math.min(requestedPage, totalPages);
    const offset = (page - 1) * limit;
    const [projects] = await db.execute(`
        SELECT p.ProjectCode, p.ProjectName, p.ProjectProblems, p.ProjectSolutions, p.ProjectAbstract,
               p.ProjectStatus, p.StudentRegNumber, p.created_at, o.OptionName, d.DepartmentName,
               s.StudentFirstName, s.StudentLastName
        ${from}
        ${where} ORDER BY p.updated_at DESC LIMIT ? OFFSET ?
    `, [...params, limit, offset]);
    return { projects, page, totalPages, keyword };
}

app.get('/discover', requireLogin, async (req, res) => {
    try {
        const keyword = String(req.query.q || '').trim();
        const requested = Number.parseInt(req.query.page, 10);
        const page = Number.isInteger(requested) && requested > 0 ? requested : 1;
        res.render('discover', await getDiscoverPage(keyword, page));
    } catch (error) {
        console.error('PROJECT LIBRARY ERROR:', error.message);
        res.status(500).send('Unable to load the approved project library.');
    }
});

app.get('/discover/search', requireLogin, async (req, res) => {
    try {
        const keyword = String(req.query.q || '').trim();
        const requested = Number.parseInt(req.query.page, 10);
        const page = Number.isInteger(requested) && requested > 0 ? requested : 1;
        const result = await getDiscoverPage(keyword, page);
        res.render('discover-list', result);
    } catch (error) {
        console.error('PROJECT LIBRARY SEARCH ERROR:', error.message);
        res.status(500).send('Project search failed. Please try again.');
    }
});

// ===============================
// PROJECT HELPER FUNCTIONS
// ===============================

async function getProjectPage(studentRegNumber, keyword, page) {

    const limit = 5;
    const search = buildProjectSearchCondition(keyword);
    const whereSQL = `WHERE p.StudentRegNumber = ?${search.sql}`;
    const fromSQL = `FROM project p
        LEFT JOIN \`option\` o ON o.OptionCode = p.OptionCode
        LEFT JOIN department d ON d.DepartmentCode = o.DepartmentCode
        LEFT JOIN student s ON s.StudentRegNumber = p.StudentRegNumber`;
    const params = [studentRegNumber, ...search.values];

    const [countResult] = await db.execute(
        `SELECT COUNT(*) AS total ${fromSQL} ${whereSQL}`,
        params
    );

    const total = countResult[0].total;
    const totalPages = Math.max(1, Math.ceil(total / limit));

    const safePage = Math.min(page, totalPages);
    const safeOffset = (safePage - 1) * limit;

    const [projects] = await db.execute(
        `
        SELECT p.*, o.OptionName
        ${fromSQL}
        ${whereSQL}
        ORDER BY p.created_at DESC
        LIMIT ? OFFSET ?
        `,
        [...params, limit, safeOffset]
    );

    return {
        projects,
        page: safePage,
        totalPages,
        total
    };
}

async function findDepartmentTitleDuplicate(projectName, studentOptionCode, excludedProjectCode = null) {
    const params = [studentOptionCode, projectName.trim()];
    let exclusion = '';
    if (excludedProjectCode !== null) {
        exclusion = ' AND existing.ProjectCode <> ?';
        params.push(excludedProjectCode);
    }
    const [[duplicate]] = await db.execute(`
        SELECT existing.ProjectCode, existing.ProjectName, existing.ProjectStatus, d.DepartmentName
        FROM project existing
        JOIN \`option\` existing_option ON existing_option.OptionCode = existing.OptionCode
        JOIN \`option\` student_option ON student_option.OptionCode = ?
        LEFT JOIN department d ON d.DepartmentCode = existing_option.DepartmentCode
        WHERE existing_option.DepartmentCode = student_option.DepartmentCode
          AND LOWER(TRIM(existing.ProjectName)) = LOWER(TRIM(?))
          AND COALESCE(existing.ProjectStatus, 'Pending') <> 'Rejected'${exclusion}
        ORDER BY existing.created_at DESC
        LIMIT 1
    `, params);
    return duplicate || null;
}

// ===============================
// PROJECT LIST
// ===============================

app.get('/projects', requireLogin, async (req, res) => {

    try {

        const keyword = String(req.query.q || '').trim();
        const requestedPage = parseInt(req.query.page, 10);
        const page = Number.isInteger(requestedPage) && requestedPage > 0
            ? requestedPage
            : 1;

        const result = await getProjectPage(
            req.session.student.StudentRegNumber,
            keyword,
            page
        );
        const [adminUpdates] = await db.execute(`
            SELECT ProjectCode, ProjectName, ProjectStatus, ReviewComment, ProjectMessages, updated_at
            FROM project
            WHERE StudentRegNumber = ?
              AND (COALESCE(ProjectStatus, 'Pending') <> 'Pending' OR ReviewComment IS NOT NULL)
            ORDER BY updated_at DESC LIMIT 5
        `, [req.session.student.StudentRegNumber]);
        adminUpdates.forEach(update => {
            const messages = parseProjectMessages(update.ProjectMessages).filter(entry => entry.SenderRole === 'Administrator');
            update.AdminNotification = messages.length ? messages[messages.length - 1].MessageBody : null;
        });

        res.render('projects', {
            ...result,
            adminUpdates,
            keyword,
            error: null
        });

    } catch (error) {

        console.error('PROJECT LIST ERROR:', error.message);

        res.status(500).send('Unable to load projects.');
    }
});

app.get('/projects/my', requireLogin, async (req, res) => {
    try {
        const keyword = String(req.query.q || '').trim();
        const requestedPage = Number.parseInt(req.query.page, 10);
        const page = Number.isInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
        const result = await getProjectPage(req.session.student.StudentRegNumber, keyword, page);
        res.render('my-projects', { ...result, keyword, projectListPath: '/projects/my' });
    } catch (error) {
        console.error('MY PROJECTS PAGE ERROR:', error.message);
        res.status(500).send('Unable to load your projects.');
    }
});

app.get('/projects/my/search', requireLogin, async (req, res) => {
    try {
        const keyword = String(req.query.q || '').trim();
        const requestedPage = Number.parseInt(req.query.page, 10);
        const page = Number.isInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
        const result = await getProjectPage(req.session.student.StudentRegNumber, keyword, page);
        res.render('project-list', { ...result, keyword, projectListPath: '/projects/my' });
    } catch (error) {
        console.error('MY PROJECTS SEARCH ERROR:', error.message);
        res.status(500).send('Unable to search your projects.');
    }
});

app.get('/student/profile', requireLogin, async (req, res) => {
    try {
        const [[student]] = await db.execute(`
            SELECT StudentRegNumber, StudentFirstName, StudentLastName, StudentGender, StudentEmail, StudentPhoneNumber
            FROM student WHERE StudentRegNumber = ?
        `, [req.session.student.StudentRegNumber]);
        if (!student) return res.status(404).send('Student account not found.');
        req.session.student = { ...req.session.student, ...student };
        res.render('student-profile', { student, error: req.query.error || null, message: req.query.message || null });
    } catch (error) {
        console.error('STUDENT PROFILE LOAD ERROR:', error.message);
        res.status(500).send('Unable to load your profile.');
    }
});

app.post('/student/profile', requireLogin, async (req, res) => {
    const studentRegNumber = req.session.student.StudentRegNumber;
    const profile = {
        StudentFirstName: String(req.body.StudentFirstName || '').trim(),
        StudentLastName: String(req.body.StudentLastName || '').trim(),
        StudentGender: String(req.body.StudentGender || '').trim(),
        StudentEmail: String(req.body.StudentEmail || '').trim().toLowerCase(),
        StudentPhoneNumber: String(req.body.StudentPhoneNumber || '').trim()
    };
    const renderError = (status, error) => res.status(status).render('student-profile', { student: { ...req.session.student, ...profile }, error, message: null });
    if (!profile.StudentFirstName || profile.StudentFirstName.length > 100 || !profile.StudentLastName || profile.StudentLastName.length > 100 ||
        !['Male', 'Female'].includes(profile.StudentGender) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(profile.StudentEmail) || profile.StudentEmail.length > 150 ||
        !profile.StudentPhoneNumber || profile.StudentPhoneNumber.length > 20) {
        return renderError(400, 'Enter valid profile details in each field.');
    }
    try {
        const [result] = await db.execute(`
            UPDATE student SET StudentFirstName = ?, StudentLastName = ?, StudentGender = ?, StudentEmail = ?, StudentPhoneNumber = ?
            WHERE StudentRegNumber = ?
        `, [profile.StudentFirstName, profile.StudentLastName, profile.StudentGender, profile.StudentEmail, profile.StudentPhoneNumber, studentRegNumber]);
        if (!result.affectedRows) {
            const [[account]] = await db.execute('SELECT StudentRegNumber FROM student WHERE StudentRegNumber = ?', [studentRegNumber]);
            if (!account) return renderError(404, 'Student account not found.');
        }
        req.session.student = { ...req.session.student, ...profile };
        res.redirect('/student/profile?message=' + encodeURIComponent('Profile updated successfully.'));
    } catch (error) {
        console.error('STUDENT PROFILE UPDATE ERROR:', error.message);
        return renderError(error.code === 'ER_DUP_ENTRY' ? 409 : 500,
            error.code === 'ER_DUP_ENTRY' ? 'That email address or phone number is already used by another student.' : 'Unable to update your profile.');
    }
});

app.post('/student/profile/password', requireLogin, async (req, res) => {
    const studentRegNumber = req.session.student.StudentRegNumber;
    const currentPassword = String(req.body.currentPassword || '');
    const newPassword = String(req.body.newPassword || '');
    const confirmPassword = String(req.body.confirmPassword || '');
    if (newPassword.length < 8 || newPassword.length > 128 || newPassword !== confirmPassword) {
        return res.redirect('/student/profile?error=' + encodeURIComponent('Use a new password of at least 8 characters and enter it the same way twice.'));
    }
    try {
        const [[account]] = await db.execute('SELECT StudentPassword FROM student WHERE StudentRegNumber = ?', [studentRegNumber]);
        if (!account || !await bcrypt.compare(currentPassword, account.StudentPassword)) {
            return res.redirect('/student/profile?error=' + encodeURIComponent('Current password is incorrect.'));
        }
        const passwordHash = await bcrypt.hash(newPassword, 12);
        await db.execute('UPDATE student SET StudentPassword = ? WHERE StudentRegNumber = ?', [passwordHash, studentRegNumber]);
        res.redirect('/student/profile?message=' + encodeURIComponent('Password changed successfully.'));
    } catch (error) {
        console.error('STUDENT PASSWORD CHANGE ERROR:', error.message);
        res.redirect('/student/profile?error=' + encodeURIComponent('Unable to change your password.'));
    }
});

// ===============================
// LIVE SEARCH ENDPOINT
// ===============================

app.get('/projects/search', requireLogin, async (req, res) => {

    try {

        const keyword = String(req.query.q || '').trim();
        const requestedPage = parseInt(req.query.page, 10);
        const page = Number.isInteger(requestedPage) && requestedPage > 0
            ? requestedPage
            : 1;

        const result = await getProjectPage(
            req.session.student.StudentRegNumber,
            keyword,
            page
        );

        res.render('project-list', {
            ...result,
            keyword
        });

    } catch (error) {

        console.error('LIVE SEARCH ERROR:', error.message);

        res.status(500).send('Search failed. Please try again.');
    }
});

// ===============================
// NEW PROJECT FORM
// ===============================

app.get('/projects/new', requireLogin, async (req, res) => {
    try {
        const [options] = await db.execute('SELECT o.OptionCode, o.OptionName, o.DepartmentCode, d.DepartmentName FROM `option` o LEFT JOIN department d ON d.DepartmentCode = o.DepartmentCode WHERE o.OptionCode = ?', [req.session.student.StudentOptionCode]);
        res.render('project-form', { project: null, options, programLocked: true, error: null, formAction: '/projects' });
    } catch (error) {
        console.error('NEW PROJECT FORM ERROR:', error.message);
        res.status(500).send('Unable to open the proposal form.');
    }
});

app.get('/projects/title-check', requireLogin, async (req, res) => {
    const projectName = String(req.query.q || '').trim();
    const excludedProjectCode = Number(req.query.exclude);
    if (projectName.length < 3) return res.json({ duplicate: null });
    try {
        const duplicate = await findDepartmentTitleDuplicate(
            projectName,
            req.session.student.StudentOptionCode,
            Number.isSafeInteger(excludedProjectCode) && excludedProjectCode > 0 ? excludedProjectCode : null
        );
        res.json({ duplicate });
    } catch (error) {
        console.error('PROJECT TITLE CHECK ERROR:', error.message);
        res.status(500).json({ error: 'Unable to check this project title.' });
    }
});

// ===============================
// CREATE PROJECT
// ===============================

app.post('/projects', requireLogin, async (req, res) => {

    const {
        ProjectName,
        ProjectProblems,
        ProjectSolutions,
        ProjectAbstract
    } = req.body;
    const OptionCode = req.session.student.StudentOptionCode;

    const formProject = {
        OptionCode,
        ProjectName,
        ProjectProblems,
        ProjectSolutions,
        ProjectAbstract
    };
    let savedFiles = {};

    try {

        if (
            !OptionCode?.trim() ||
            !ProjectName?.trim() ||
            !ProjectProblems?.trim() ||
            !ProjectSolutions?.trim() ||
            !ProjectAbstract?.trim()
        ) {
            const [options] = await db.execute('SELECT o.OptionCode, o.OptionName, o.DepartmentCode, d.DepartmentName FROM `option` o LEFT JOIN department d ON d.DepartmentCode = o.DepartmentCode WHERE o.OptionCode = ?', [OptionCode]);
            return res.status(400).render('project-form', {
                project: formProject,
                options,
                programLocked: true,
                error: 'Please complete all project fields.',
                formAction: '/projects'
            });
        }

        const [validOptions] = await db.execute('SELECT OptionCode FROM `option` WHERE OptionCode = ?', [OptionCode.trim()]);
        if (!validOptions.length) {
            const [options] = await db.execute('SELECT o.OptionCode, o.OptionName, o.DepartmentCode, d.DepartmentName FROM `option` o LEFT JOIN department d ON d.DepartmentCode = o.DepartmentCode WHERE o.OptionCode = ?', [OptionCode]);
            return res.status(400).render('project-form', {
                project: formProject,
                options,
                programLocked: true,
                error: 'Choose a valid program for this proposal.',
                formAction: '/projects'
            });
        }

        const duplicate = await findDepartmentTitleDuplicate(ProjectName, OptionCode.trim());
        if (duplicate) {
            const [options] = await db.execute('SELECT o.OptionCode, o.OptionName, o.DepartmentCode, d.DepartmentName FROM `option` o LEFT JOIN department d ON d.DepartmentCode = o.DepartmentCode WHERE o.OptionCode = ?', [OptionCode]);
            return res.status(409).render('project-form', {
                project: formProject,
                options,
                programLocked: true,
                error: `A project with this title already exists in the ${duplicate.DepartmentName || 'same'} department (Project #${duplicate.ProjectCode}, ${duplicate.ProjectStatus}). Change the title before submitting.`,
                formAction: '/projects'
            });
        }

        savedFiles = await saveProposalAttachments(req.body);
        const [inserted] = await db.execute(
            `
            INSERT INTO Project (
                OptionCode,
                ProjectName,
                ProjectProblems,
                ProjectSolutions,
                ProjectAbstract,
                ProjectDissertation,
                ProjectSourceCodes,
                StudentRegNumber,
                ProjectStatus
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Pending')
            `,
            [
                OptionCode.trim(),
                ProjectName.trim(),
                ProjectProblems.trim(),
                ProjectSolutions.trim(),
                ProjectAbstract.trim(),
                savedFiles.dissertation,
                savedFiles.source,
                req.session.student.StudentRegNumber
            ]
        );

        if (req.is('application/json')) return res.status(201).json({ success: true, projectCode: inserted.insertId });
        res.redirect('/projects?message=Project submitted successfully.');

    } catch (error) {

        await removeProjectAttachments(savedFiles.dissertation, savedFiles.source);

        console.error('CREATE PROJECT ERROR:', error.message);

        if (req.is('application/json')) return res.status(400).json({ error: error.message || 'Unable to submit project.' });

        const [options] = await db.execute('SELECT o.OptionCode, o.OptionName, o.DepartmentCode, d.DepartmentName FROM `option` o LEFT JOIN department d ON d.DepartmentCode = o.DepartmentCode WHERE o.OptionCode = ?', [OptionCode]);
        res.status(500).render('project-form', {
            project: formProject,
            options,
            programLocked: true,
            error: 'Unable to submit your project.',
            formAction: '/projects'
        });
    }
});

// ===============================
// EDIT PROJECT FORM
// ===============================

app.get('/projects/edit/:id', requireLogin, async (req, res) => {

    try {

        const projectId = Number(req.params.id);

        if (!Number.isSafeInteger(projectId) || projectId < 1) {
            return res.status(400).send('Invalid project ID.');
        }

        const [projects] = await db.execute(
            `
            SELECT * FROM project
            WHERE ProjectCode = ? AND StudentRegNumber = ?
            `,
            [
                projectId,
                req.session.student.StudentRegNumber
            ]
        );

        if (projects.length === 0) {
            return res.status(404).send('Project not found.');
        }

        const project = projects[0];

        const [options] = await db.execute('SELECT o.OptionCode, o.OptionName, o.DepartmentCode, d.DepartmentName FROM `option` o LEFT JOIN department d ON d.DepartmentCode = o.DepartmentCode WHERE o.OptionCode = ?', [req.session.student.StudentOptionCode]);

        if (project.ProjectStatus !== 'Pending') {
            return res.status(403).send(
                'You cannot edit a project after it has been reviewed.'
            );
        }

        res.render('project-form', {
            project,
            options,
            programLocked: true,
            error: null,
            formAction: `/projects/edit/${project.ProjectCode}`
        });

    } catch (error) {

        console.error('EDIT PAGE ERROR:', error.message);

        res.status(500).send('Unable to open project.');
    }
});

// ===============================
// UPDATE PROJECT
// ===============================

app.post('/projects/edit/:id', requireLogin, async (req, res) => {

    const projectId = Number(req.params.id);

    const {
        ProjectName,
        ProjectProblems,
        ProjectSolutions,
        ProjectAbstract
    } = req.body;
    const OptionCode = req.session.student.StudentOptionCode;

    const formProject = {
        ProjectCode: projectId,
        OptionCode,
        ProjectName,
        ProjectProblems,
        ProjectSolutions,
        ProjectAbstract
    };
    let savedFiles = {};
    let oldFiles = {};

    try {

        if (!Number.isSafeInteger(projectId) || projectId < 1) {
            return res.status(400).send('Invalid project ID.');
        }

        if (
            !OptionCode?.trim() ||
            !ProjectName?.trim() ||
            !ProjectProblems?.trim() ||
            !ProjectSolutions?.trim() ||
            !ProjectAbstract?.trim()
        ) {
            const [options] = await db.execute('SELECT o.OptionCode, o.OptionName, o.DepartmentCode, d.DepartmentName FROM `option` o LEFT JOIN department d ON d.DepartmentCode = o.DepartmentCode WHERE o.OptionCode = ?', [OptionCode]);
            return res.status(400).render('project-form', {
                project: formProject,
                options,
                programLocked: true,
                error: 'Please complete all project fields.',
                formAction: `/projects/edit/${projectId}`
            });
        }

        const [validOptions] = await db.execute('SELECT OptionCode FROM `option` WHERE OptionCode = ?', [OptionCode.trim()]);
        if (!validOptions.length) {
            const [options] = await db.execute('SELECT o.OptionCode, o.OptionName, o.DepartmentCode, d.DepartmentName FROM `option` o LEFT JOIN department d ON d.DepartmentCode = o.DepartmentCode WHERE o.OptionCode = ?', [OptionCode]);
            return res.status(400).render('project-form', {
                project: formProject,
                options,
                programLocked: true,
                error: 'Choose a valid program for this proposal.',
                formAction: `/projects/edit/${projectId}`
            });
        }

        const duplicate = await findDepartmentTitleDuplicate(ProjectName, OptionCode.trim(), projectId);
        if (duplicate) {
            const [options] = await db.execute('SELECT o.OptionCode, o.OptionName, o.DepartmentCode, d.DepartmentName FROM `option` o LEFT JOIN department d ON d.DepartmentCode = o.DepartmentCode WHERE o.OptionCode = ?', [OptionCode]);
            return res.status(409).render('project-form', {
                project: formProject,
                options,
                programLocked: true,
                error: `A project with this title already exists in your department (Project #${duplicate.ProjectCode}, ${duplicate.ProjectStatus}). Change the title before saving.`,
                formAction: `/projects/edit/${projectId}`
            });
        }

        const [[existingProject]] = await db.execute(
            `SELECT ProjectDissertation, ProjectSourceCodes FROM project
             WHERE ProjectCode = ? AND StudentRegNumber = ? AND ProjectStatus = 'Pending'`,
            [projectId, req.session.student.StudentRegNumber]
        );
        if (!existingProject) return res.status(403).send('Project not found or it is no longer editable.');
        oldFiles = existingProject;
        savedFiles = await saveProposalAttachments(req.body);
        const [result] = await db.execute(
            `
            UPDATE Project
            SET
                OptionCode = ?,
                ProjectName = ?,
                ProjectProblems = ?,
                ProjectSolutions = ?,
                ProjectAbstract = ?,
                ProjectDissertation = COALESCE(?, ProjectDissertation),
                ProjectSourceCodes = COALESCE(?, ProjectSourceCodes)
            WHERE ProjectCode = ?
            AND StudentRegNumber = ?
            AND ProjectStatus = 'Pending'
            `,
            [
                OptionCode.trim(),
                ProjectName.trim(),
                ProjectProblems.trim(),
                ProjectSolutions.trim(),
                ProjectAbstract.trim(),
                savedFiles.dissertation,
                savedFiles.source,
                projectId,
                req.session.student.StudentRegNumber
            ]
        );

        if (result.affectedRows === 0) {
            return res.status(403).send(
                'Project not found or it is no longer editable.'
            );
        }

        await removeProjectAttachments(
            savedFiles.dissertation ? oldFiles.ProjectDissertation : null,
            savedFiles.source ? oldFiles.ProjectSourceCodes : null
        );
        if (req.is('application/json')) return res.json({ success: true, projectCode: projectId });
        res.redirect('/projects?message=Project updated successfully.');

    } catch (error) {

        await removeProjectAttachments(savedFiles.dissertation, savedFiles.source);

        console.error('UPDATE PROJECT ERROR:', error.message);

        if (req.is('application/json')) return res.status(400).json({ error: error.message || 'Unable to update project.' });

        const [options] = await db.execute('SELECT o.OptionCode, o.OptionName, o.DepartmentCode, d.DepartmentName FROM `option` o LEFT JOIN department d ON d.DepartmentCode = o.DepartmentCode WHERE o.OptionCode = ?', [OptionCode]);
        res.status(500).render('project-form', {
            project: formProject,
            options,
            programLocked: true,
            error: 'Unable to update project.',
            formAction: `/projects/edit/${projectId}`
        });
    }
});

// ===============================
// PROJECT DETAILS - READ
// ===============================

app.get('/projects/view/:id', requireLogin, async (req, res) => {

    try {

        const projectId = Number(req.params.id);

        if (!Number.isSafeInteger(projectId) || projectId < 1) {
            return res.status(400).send('Invalid project ID.');
        }

        const [projects] = await db.execute(
            `
            SELECT p.*, o.OptionName, su.SupervisorFirstName AS AssignedSupervisorFirstName,
                   su.SupervisorLastName AS AssignedSupervisorLastName,
                   su.SupervisorEmail AS AssignedSupervisorEmail
            FROM project p
            LEFT JOIN \`option\` o ON o.OptionCode = p.OptionCode
            LEFT JOIN supervisor su ON su.ProjectCode = p.ProjectCode
            WHERE p.ProjectCode = ? AND p.StudentRegNumber = ?
            `,
            [
                projectId,
                req.session.student.StudentRegNumber
            ]
        );

        if (projects.length === 0) {
            return res.status(404).send('Project not found.');
        }

        const updates = projectProgressEntry(projects[0]);
        const messages = projectConversationEntries(projects[0]);

        res.render('project-details', { project: projects[0], updates, messages, message: req.query.message || null });

    } catch (error) {

        console.error('PROJECT DETAILS ERROR:', error.message);

        res.status(500).send('Unable to load project details.');
    }
});

app.get('/projects/:id/attachments/:kind', requireLogin, async (req, res) => {
    const projectCode = Number(req.params.id);
    if (!Number.isSafeInteger(projectCode) || projectCode < 1 || !['dissertation', 'source'].includes(req.params.kind)) {
        return res.status(400).send('Invalid attachment request.');
    }
    try {
        const [[project]] = await db.execute(
            'SELECT ProjectCode, StudentRegNumber, ProjectDissertation, ProjectSourceCodes FROM project WHERE ProjectCode = ?',
            [projectCode]
        );
        if (!project || project.StudentRegNumber !== req.session.student.StudentRegNumber) return res.status(404).send('Project not found.');
        const attachment = req.params.kind === 'dissertation' ? project.ProjectDissertation : project.ProjectSourceCodes;
        if (!attachment) return res.status(404).send('Attachment not found.');
        if (!isStoredProjectAttachment(attachment)) {
            if (/^https?:\/\//i.test(attachment)) return res.redirect(attachment);
            return res.status(404).send('Attachment not found.');
        }
        const downloadName = `project-${projectCode}-${req.params.kind}${path.extname(attachment)}`;
        return res.download(path.join(projectUploadDirectory, path.basename(attachment)), downloadName, error => {
            if (error && !res.headersSent) res.status(404).send('Attachment file is unavailable.');
        });
    } catch (error) {
        console.error('STUDENT PROJECT ATTACHMENT ERROR:', error.message);
        res.status(500).send('Unable to download this attachment.');
    }
});

app.get('/discover/view/:id', requireLogin, async (req, res) => {
    const projectId = Number(req.params.id);
    if (!Number.isSafeInteger(projectId) || projectId < 1) return res.status(400).send('Invalid project ID.');
    try {
        const [projects] = await db.execute(`
            SELECT p.*, o.OptionName, su.SupervisorFirstName AS AssignedSupervisorFirstName,
                   su.SupervisorLastName AS AssignedSupervisorLastName,
                   su.SupervisorEmail AS AssignedSupervisorEmail
            FROM project p
            LEFT JOIN \`option\` o ON o.OptionCode = p.OptionCode
            LEFT JOIN supervisor su ON su.ProjectCode = p.ProjectCode
            WHERE p.ProjectCode = ?
              AND p.ProjectStatus IN ('Approved', 'In Progress', 'Completed')
        `, [projectId]);
        if (!projects.length) return res.status(404).send('Approved project not found.');
        const updates = projectProgressEntry(projects[0]);
        res.render('project-details', { project: projects[0], updates, messages: [], library: true, message: null });
    } catch (error) {
        console.error('LIBRARY PROJECT DETAILS ERROR:', error.message);
        res.status(500).send('Unable to load this project.');
    }
});

app.post('/projects/:id/messages', requireLogin, async (req, res) => {
    const projectId = Number(req.params.id);
    const message = String(req.body.message || '').trim();
    if (!Number.isSafeInteger(projectId) || projectId < 1 || !message || message.length > 4000) {
        return res.status(400).send('Enter a message of no more than 4000 characters.');
    }
    try {
        const [ownedProjects] = await db.execute(`
            SELECT p.ProjectCode FROM project p
            JOIN supervisor assigned ON assigned.ProjectCode = p.ProjectCode
            WHERE p.ProjectCode = ? AND p.StudentRegNumber = ?
              AND p.ProjectStatus IN ('Approved', 'In Progress', 'Completed')
        `, [projectId, req.session.student.StudentRegNumber]);
        if (!ownedProjects.length) return res.status(403).send('A supervisor must be assigned before you can send a message.');
        await appendProjectMessage(projectId, 'Student', req.session.student.StudentRegNumber, message);
        res.redirect(`/projects/view/${projectId}?message=${encodeURIComponent('Message sent to your supervisor.')}`);
    } catch (error) {
        console.error('STUDENT PROJECT MESSAGE ERROR:', error.message);
        res.status(500).send('Unable to send your message.');
    }
});

app.post('/supervisor/projects/:id/messages', requireStaffRole('supervisor'), async (req, res) => {
    const projectId = Number(req.params.id);
    const message = String(req.body.message || '').trim();
    if (!Number.isSafeInteger(projectId) || projectId < 1 || !message || message.length > 4000) {
        return res.status(400).send('Enter a message of no more than 4000 characters.');
    }
    try {
        const [assignedProjects] = await db.execute(`
            SELECT p.ProjectCode FROM project p
            JOIN supervisor assigned ON assigned.ProjectCode = p.ProjectCode
            WHERE p.ProjectCode = ? AND assigned.SupervisorEmail = ?
              AND p.ProjectStatus IN ('Approved', 'In Progress', 'Completed')
        `, [projectId, req.session.staff.email]);
        if (!assignedProjects.length) return res.status(403).send('This project is not assigned to you.');
        await appendProjectMessage(projectId, 'Supervisor', req.session.staff.email, message);
        res.redirect('/supervisor?message=' + encodeURIComponent('Reply sent to the student.'));
    } catch (error) {
        console.error('SUPERVISOR PROJECT MESSAGE ERROR:', error.message);
        res.status(500).send('Unable to send your reply.');
    }
});

app.post('/projects/:id/deliverables', requireLogin, async (req, res) => {
    const projectId = Number(req.params.id);
    const dissertation = String(req.body.ProjectDissertation || '').trim();
    const sourceCodes = String(req.body.ProjectSourceCodes || '').trim();
    const validHttpUrl = (value) => {
        try {
            const parsed = new URL(value);
            return ['http:', 'https:'].includes(parsed.protocol) && value.length <= 255;
        } catch {
            return false;
        }
    };
    if (!Number.isSafeInteger(projectId) || projectId < 1 || !validHttpUrl(dissertation) || !validHttpUrl(sourceCodes)) {
        return res.status(400).send('Enter valid web links for both the dissertation and source code.');
    }
    try {
        const [result] = await db.execute(`
            UPDATE project SET ProjectDissertation = ?, ProjectSourceCodes = ?
            WHERE ProjectCode = ? AND StudentRegNumber = ? AND ProjectStatus = 'Completed'
        `, [dissertation, sourceCodes, projectId, req.session.student.StudentRegNumber]);
        if (!result.affectedRows) return res.status(403).send('Only completed projects can receive final deliverables.');
        res.redirect(`/projects/view/${projectId}?message=${encodeURIComponent('Final deliverables saved.')}`);
    } catch (error) {
        console.error('PROJECT DELIVERABLE ERROR:', error.message);
        res.status(500).send('Unable to save the final deliverables.');
    }
});

// ===============================
// DELETE PROJECT
// ===============================

app.post('/projects/delete/:id', requireLogin, async (req, res) => {

    try {

        const projectId = Number(req.params.id);

        if (!Number.isSafeInteger(projectId) || projectId < 1) {
            return res.status(400).send('Invalid project ID.');
        }

        const [[attachments]] = await db.execute(
            `SELECT ProjectDissertation, ProjectSourceCodes FROM project
             WHERE ProjectCode = ? AND StudentRegNumber = ? AND ProjectStatus = 'Pending'`,
            [projectId, req.session.student.StudentRegNumber]
        );

        const [result] = await db.execute(
            `
            DELETE FROM Project
            WHERE ProjectCode = ?
            AND StudentRegNumber = ?
            AND ProjectStatus = 'Pending'
            `,
            [
                projectId,
                req.session.student.StudentRegNumber
            ]
        );

        if (result.affectedRows === 0) {
            return res.status(403).send(
                'Project not found or it can no longer be deleted.'
            );
        }

        if (attachments) await removeProjectAttachments(attachments.ProjectDissertation, attachments.ProjectSourceCodes);

        res.redirect('/projects?message=Project deleted successfully.');

    } catch (error) {

        console.error('DELETE PROJECT ERROR:', error.message);

        res.status(500).send('Unable to delete project.');
    }
});

// ===============================
// SERVER ERROR HANDLER
// ===============================

app.use((req, res) => {
    res.status(404).send('Page not found.');
});

// ===============================
// START SERVER
// ===============================

connectDB()
    .then(() => {

        app.listen(PORT, () => {
            console.log('===================================');
            console.log('RP MUSANZE FYP PORTAL');
            console.log(`Server: http://localhost:${PORT}`);
            console.log('===================================');
        });

    })
    .catch((error) => {
        console.error('Application could not start:', error.message);
        process.exit(1);
    });
