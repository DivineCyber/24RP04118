
const mysql = require('mysql2/promise');

const academicDepartments = [
    ['CIV', 'Civil Engineering'],
    ['MEC', 'Mechanical Engineering'],
    ['EEE', 'Electrical and Electronics Engineering'],
    ['MIN', 'Mining Engineering'],
    ['ITD', 'Information Technology'],
    ['ECM', 'e-Commerce']
];

const academicOptions = [
    ['CIV', 'Construction Technology', 'CIV'],
    ['QSV', 'Quantity Surveying', 'CIV'],
    ['WST', 'Water and Sanitation Technology', 'CIV'],
    ['GEO', 'Geomatics / Land Surveying', 'CIV'],
    ['HWT', 'Highway Technology', 'CIV'],
    ['AUT', 'Automobile Technology', 'MEC'],
    ['TET', 'Electrical Technology', 'EEE'],
    ['MIN', 'Mining Technology', 'MIN'],
    ['ITT', 'Information Technology', 'ITD'],
    ['CSA', 'e-Commerce', 'ECM']
];

const musanzeDepartmentCodes = academicDepartments.map(([code]) => code);

// Create connection pool for the FYP database
const db = mysql.createPool({
    host: 'localhost',
    user: 'root',
    password: '',
    database: 'fyp',

    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0
});

// Test database connection
async function connectDB() {
    let connection;

    try {
        connection = await db.getConnection();

        await connection.ping();

        const [studentOptionColumn] = await connection.query(
            `SHOW COLUMNS FROM student LIKE 'StudentOptionCode'`
        );
        if (!studentOptionColumn.length) {
            await connection.query(
                'ALTER TABLE student ADD COLUMN StudentOptionCode VARCHAR(20) NULL AFTER StudentPhoneNumber'
            );
        }

        const [supervisorDepartmentColumn] = await connection.query(
            `SHOW COLUMNS FROM supervisor LIKE 'SupervisorDepartmentCode'`
        );
        if (!supervisorDepartmentColumn.length) {
            await connection.query(
                'ALTER TABLE supervisor ADD COLUMN SupervisorDepartmentCode VARCHAR(20) NULL AFTER SupervisorPhoneNumber'
            );
        }

        const [supervisorActiveColumn] = await connection.query(
            `SHOW COLUMNS FROM supervisor LIKE 'SupervisorIsActive'`
        );
        if (!supervisorActiveColumn.length) {
            await connection.query(
                'ALTER TABLE supervisor ADD COLUMN SupervisorIsActive TINYINT(1) NOT NULL DEFAULT 1 AFTER SupervisorPassword'
            );
        }

        const [optionDepartmentColumn] = await connection.query(
            `SHOW COLUMNS FROM \`option\` LIKE 'DepartmentCode'`
        );
        if (!optionDepartmentColumn.length) {
            await connection.query(
                'ALTER TABLE `option` ADD COLUMN DepartmentCode VARCHAR(20) NULL AFTER OptionName'
            );
        }

        const [musanzeOptionColumn] = await connection.query(
            `SHOW COLUMNS FROM \`option\` LIKE 'IsMusanzeOption'`
        );
        if (!musanzeOptionColumn.length) {
            await connection.query(
                'ALTER TABLE `option` ADD COLUMN IsMusanzeOption TINYINT(1) NOT NULL DEFAULT 0 AFTER DepartmentCode'
            );
        }

        const [legacyDepartmentOptionColumn] = await connection.query(
            `SHOW COLUMNS FROM department LIKE 'OptionCode'`
        );
        if (legacyDepartmentOptionColumn.length) {
            await connection.query(`
                UPDATE \`option\` o
                JOIN (
                    SELECT OptionCode, MIN(DepartmentCode) AS DepartmentCode
                    FROM department
                    WHERE OptionCode IS NOT NULL
                    GROUP BY OptionCode
                    HAVING COUNT(DISTINCT DepartmentCode) = 1
                ) legacy_mapping ON legacy_mapping.OptionCode = o.OptionCode
                SET o.DepartmentCode = legacy_mapping.DepartmentCode
                WHERE o.DepartmentCode IS NULL
            `);
        }

        for (const [departmentCode, departmentName] of academicDepartments) {
            await connection.execute(
                'INSERT IGNORE INTO department (DepartmentCode, DepartmentName) VALUES (?, ?)',
                [departmentCode, departmentName]
            );
        }
        // Clear the selectable catalog before reseeding its fixed department/program list.
        await connection.query('UPDATE `option` SET IsMusanzeOption = 0');

        for (const [optionCode, optionName, departmentCode] of academicOptions) {
            await connection.execute(`
                INSERT INTO \`option\` (OptionCode, OptionName, DepartmentCode, IsMusanzeOption)
                VALUES (?, ?, ?, 1)
                ON DUPLICATE KEY UPDATE
                    OptionName = VALUES(OptionName),
                    DepartmentCode = VALUES(DepartmentCode),
                    IsMusanzeOption = 1
            `, [optionCode, optionName, departmentCode]);
        }

        // Existing projects keep their existing option codes; associate their supervisors
        // only when that option identifies one department.
        await connection.query(`
            UPDATE supervisor su
            JOIN project p ON p.ProjectCode = su.ProjectCode
            JOIN \`option\` o ON o.OptionCode = p.OptionCode
            SET su.SupervisorDepartmentCode = o.DepartmentCode
            WHERE su.SupervisorDepartmentCode IS NULL AND o.DepartmentCode IS NOT NULL
        `);

        // Retain existing program assignments when all of a student's projects agree.
        await connection.query(`
            UPDATE student s
            JOIN (
                SELECT StudentRegNumber, MIN(OptionCode) AS OptionCode
                FROM project
                WHERE OptionCode IS NOT NULL
                GROUP BY StudentRegNumber
                HAVING COUNT(DISTINCT OptionCode) = 1
            ) existing_program ON existing_program.StudentRegNumber = s.StudentRegNumber
            SET s.StudentOptionCode = existing_program.OptionCode
            WHERE s.StudentOptionCode IS NULL
        `);

        const [passwordColumn] = await connection.query(
            `SHOW COLUMNS FROM student LIKE 'StudentPassword'`
        );

        if (passwordColumn.length && /^int/i.test(passwordColumn[0].Type)) {
            await connection.query(
                'ALTER TABLE student MODIFY StudentPassword VARCHAR(255) NOT NULL'
            );
            console.log('Updated StudentPassword column to support hashed passwords.');
        }

        const [projectColumns] = await connection.query('SHOW COLUMNS FROM project');
        const projectColumnNames = new Set(projectColumns.map((column) => column.Field.toLowerCase()));

        if (!projectColumnNames.has('reviewcomment')) {
            await connection.query(
                'ALTER TABLE project ADD COLUMN ReviewComment TEXT NULL'
            );
        }

        const projectColumnsToAdd = [
            ['ProgressPercent', 'TINYINT UNSIGNED NOT NULL DEFAULT 0'],
            ['ProgressNotes', 'TEXT NULL'],
            ['ProgressUpdatedAt', 'DATETIME NULL'],
            ['ProjectMessages', 'LONGTEXT NULL']
        ];
        for (const [columnName, columnType] of projectColumnsToAdd) {
            if (!projectColumnNames.has(columnName.toLowerCase())) {
                await connection.query(`ALTER TABLE project ADD COLUMN \`${columnName}\` ${columnType}`);
            }
        }

        console.log('MySQL Database FYP connected successfully!');

    } catch (error) {
        console.error('Database connection failed:', error.message);
        throw error;

    } finally {
        if (connection) {
            connection.release();
        }
    }
}

// Make database connection available to server.js
module.exports = {
    db,
    connectDB,
    academicDepartments,
    academicOptions,
    musanzeDepartmentCodes
};
