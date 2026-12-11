CREATE DATABASE IF NOT EXISTS fyp CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE fyp;

CREATE TABLE IF NOT EXISTS student (
    StudentRegNumber VARCHAR(30) NOT NULL PRIMARY KEY,
    StudentFirstName VARCHAR(100) NOT NULL,
    StudentLastName VARCHAR(100) NOT NULL,
    StudentGender VARCHAR(10) NULL,
    StudentEmail VARCHAR(150) NOT NULL UNIQUE,
    StudentPhoneNumber VARCHAR(20) NOT NULL UNIQUE,
    StudentOptionCode VARCHAR(20) NULL,
    StudentPassword VARCHAR(255) NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS `option` (
    OptionCode VARCHAR(20) NOT NULL PRIMARY KEY,
    OptionName VARCHAR(100) NOT NULL,
    DepartmentCode VARCHAR(20) NULL,
    IsMusanzeOption TINYINT(1) NOT NULL DEFAULT 0,
    StudentRegNumber VARCHAR(30) NULL,
    INDEX idx_option_department (DepartmentCode),
    CONSTRAINT fk_option_student FOREIGN KEY (StudentRegNumber)
        REFERENCES student (StudentRegNumber) ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS department (
    DepartmentCode VARCHAR(20) NOT NULL PRIMARY KEY,
    DepartmentName VARCHAR(100) NOT NULL
);

INSERT IGNORE INTO department (DepartmentCode, DepartmentName) VALUES
    ('CIV', 'Civil Engineering'),
    ('MEC', 'Mechanical Engineering'),
    ('EEE', 'Electrical and Electronics Engineering'),
    ('MIN', 'Mining Engineering'),
    ('ITD', 'Information Technology'),
    ('ECM', 'e-Commerce');

INSERT INTO `option` (OptionCode, OptionName, DepartmentCode, IsMusanzeOption) VALUES
    ('CIV', 'Construction Technology', 'CIV', 1),
    ('QSV', 'Quantity Surveying', 'CIV', 1),
    ('WST', 'Water and Sanitation Technology', 'CIV', 1),
    ('GEO', 'Geomatics / Land Surveying', 'CIV', 1),
    ('HWT', 'Highway Technology', 'CIV', 1),
    ('AUT', 'Automobile Technology', 'MEC', 1),
    ('TET', 'Electrical Technology', 'EEE', 1),
    ('MIN', 'Mining Technology', 'MIN', 1),
    ('ITT', 'Information Technology', 'ITD', 1),
    ('CSA', 'e-Commerce', 'ECM', 1)
ON DUPLICATE KEY UPDATE
    OptionName = VALUES(OptionName),
    DepartmentCode = VALUES(DepartmentCode),
    IsMusanzeOption = 1;

CREATE TABLE IF NOT EXISTS project (
    ProjectCode INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
    ProjectName VARCHAR(200) NOT NULL,
    ProjectProblems TEXT NULL,
    ProjectSolutions TEXT NULL,
    ProjectAbstract TEXT NULL,
    ProjectDissertation VARCHAR(255) NULL,
    ProjectSourceCodes VARCHAR(255) NULL,
    OptionCode VARCHAR(20) NULL,
    StudentRegNumber VARCHAR(30) NULL,
    ProjectStatus ENUM('Pending', 'Approved', 'Rejected', 'In Progress', 'Completed') NOT NULL DEFAULT 'Pending',
    ReviewComment TEXT NULL,
    ProgressPercent TINYINT UNSIGNED NOT NULL DEFAULT 0,
    ProgressNotes TEXT NULL,
    ProgressUpdatedAt DATETIME NULL,
    ProjectMessages LONGTEXT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_project_student (StudentRegNumber),
    INDEX idx_project_option (OptionCode),
    CONSTRAINT fk_project_student FOREIGN KEY (StudentRegNumber)
        REFERENCES student (StudentRegNumber) ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT fk_project_option FOREIGN KEY (OptionCode)
        REFERENCES `option` (OptionCode) ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS supervisor (
    SupervisorEmail VARCHAR(150) NOT NULL PRIMARY KEY,
    SupervisorFirstName VARCHAR(100) NOT NULL,
    SupervisorLastName VARCHAR(100) NOT NULL,
    SupervisorPhoneNumber VARCHAR(20) NULL,
    SupervisorDepartmentCode VARCHAR(20) NULL,
    SupervisorPassword VARCHAR(255) NOT NULL,
    SupervisorIsActive TINYINT(1) NOT NULL DEFAULT 1,
    ProjectCode INT NULL,
    INDEX idx_supervisor_project (ProjectCode),
    INDEX idx_supervisor_department (SupervisorDepartmentCode),
    CONSTRAINT fk_supervisor_department FOREIGN KEY (SupervisorDepartmentCode)
        REFERENCES department (DepartmentCode) ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT fk_supervisor_project FOREIGN KEY (ProjectCode)
        REFERENCES project (ProjectCode) ON DELETE SET NULL ON UPDATE CASCADE
);

