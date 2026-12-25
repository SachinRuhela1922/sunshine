// .env file (CLOUDINARY_* keys) load karta hai - sabse upar hona zaroori hai
require("dotenv").config();

const express = require("express");
const mongoose = require("mongoose");
const cors = require("cors");
const Student = require("./models/Student");
const { formatDOB } = require("./utils/dob");
const Teacher = require("./models/Teacher");
const Payment = require("./models/Payment");
const Attendance = require("./models/Attendance");
const ExtraClass = require("./models/ExtraClass");
const ExamMarks = require("./models/ExamMarks");
const AdmitCard = require("./models/AdmitCard");
const Notice = require("./models/Notice");
const TimeTable = require("./models/TimeTable");
const TeacherAttendance = require("./models/TeacherAttendance");
const Class = require("./models/Class");
const Syllabus = require("./models/Syllabus");
const PromotionRecord = require("./models/PromotionRecord");
const PaperSubmission = require("./models/PaperSubmission");
const ExamTeacherPlan = require("./models/ExamTeacherPlan");
const multer = require("multer");
const cloudinary = require("cloudinary").v2;
const PDFDocument = require("pdfkit");
const { writeDateSheetPdf, EXAMS: DATE_SHEET_EXAMS } = require("./utils/dateSheetPdf");
const {
    createToken,
    createDownloadToken,
    verifyToken,
    safeEqual,
    authMiddleware,
    sanitizeBody,
    loginRateLimit,
    getSecret
} = require("./auth");
const app = express();


// ==========================================
// REQUIRED ENV VARIABLES (Render > Environment)
//   MONGODB_URI     - MongoDB Atlas connection string
//   TOKEN_SECRET    - koi bhi lamba random text (32+ characters)
//   ADMIN_PASSWORD  - admin login password
// Optional:
//   ALLOWED_ORIGINS - frontend URLs, comma se alag (e.g. https://myschool.com)
// ==========================================

const missingEnv = ["MONGODB_URI", "TOKEN_SECRET", "ADMIN_PASSWORD"]
    .filter(name => !String(process.env[name] || "").trim());

if (missingEnv.length) {
    console.error("Missing required env variables:", missingEnv.join(", "));
    process.exit(1);
}

getSecret(); // TOKEN_SECRET ki length check


// Render proxy ke peeche hai - asli client IP ke liye (login rate limit)
app.set("trust proxy", 1);
app.disable("x-powered-by");


// Middleware
const allowedOrigins = String(process.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map(s => s.trim())
    .filter(Boolean);

app.use(cors(
    allowedOrigins.length
        ? { origin: allowedOrigins }
        : {}
));

app.use(express.json({ limit: "1mb" }));
app.use(sanitizeBody);

app.use(["/api/admin/login", "/api/teachers/login", "/api/students/login"], loginRateLimit());

app.use(authMiddleware({ Teacher }));


// ==========================================
// ADMIN LOGIN
// Password ab server ke ADMIN_PASSWORD env me hai, HTML me nahi
// ==========================================

app.post("/api/admin/login", (req, res) => {

    const { password } = req.body || {};

    if (typeof password !== "string" || !password) {
        return res.status(400).json({ success: false, message: "Password is required." });
    }

    if (!safeEqual(password, process.env.ADMIN_PASSWORD.trim())) {
        return res.status(401).json({ success: false, message: "Invalid admin password." });
    }

    res.status(200).json({
        success: true,
        token: createToken({ role: "admin" })
    });
});


// ==========================================
// CLOUDINARY CONFIG
// Render dashboard > Environment me ye 3 variables daalo:
//   CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET
// ==========================================

// Extra spaces ya quotes ("...") hata deta hai - Render me ye aksar galti se lag jaate hain
const cleanEnv = (value) => String(value || "").trim().replace(/^["']|["']$/g, "");

cloudinary.config({
    cloud_name: cleanEnv(process.env.CLOUDINARY_CLOUD_NAME),
    api_key: cleanEnv(process.env.CLOUDINARY_API_KEY),
    api_secret: cleanEnv(process.env.CLOUDINARY_API_SECRET),
    secure: true
});

console.log(
    "Cloudinary config:",
    cleanEnv(process.env.CLOUDINARY_CLOUD_NAME) ? "cloud_name OK" : "cloud_name MISSING",
    "|",
    cleanEnv(process.env.CLOUDINARY_API_KEY) ? "api_key OK" : "api_key MISSING",
    "|",
    cleanEnv(process.env.CLOUDINARY_API_SECRET) ? "api_secret OK" : "api_secret MISSING"
);

const AADHAAR_FOLDER = "sunshine/aadhaar";

// Image memory me aati hai, seedha Cloudinary par jaati hai (disk par save nahi hoti)
const aadhaarUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 25 * 1024 * 1024 }, // 25 MB (badi image browser me pehle hi compress ho jaati hai)
    fileFilter: (req, file, cb) => {
        if (/^image\/(jpeg|png|webp)$/.test(file.mimetype)) {
            cb(null, true);
        } else {
            cb(new Error("ONLY_IMAGES"));
        }
    }
});

// Frontend se aayi aadhaarImage ko clean karta hai: sirf hamare
// Cloudinary folder ki image hi accept hoti hai.
function cleanAadhaarImage(img) {

    if (!img || typeof img !== "object") return undefined;

    const url = String(img.url || "");
    const publicId = String(img.publicId || "");

    if (
        !url.startsWith("https://res.cloudinary.com/") ||
        !publicId.startsWith(AADHAAR_FOLDER + "/")
    ) {
        return undefined;
    }

    return { url, publicId };
}

function applyAadhaarClean(data) {

    ["father", "mother", "documents"].forEach(key => {

        if (data[key] && typeof data[key] === "object") {

            // aadhaarImage = Front side, aadhaarBackImage = Back side
            ["aadhaarImage", "aadhaarBackImage"].forEach(field => {

                const clean = cleanAadhaarImage(data[key][field]);

                if (clean) {
                    data[key][field] = clean;
                } else {
                    delete data[key][field];
                }
            });
        }
    });
}

async function destroyCloudinaryImage(publicId) {

    if (!publicId) return;

    try {
        await cloudinary.uploader.destroy(publicId);
    } catch (error) {
        console.error("Cloudinary delete error:", error.message);
    }
}

// MongoDB Connection
mongoose
    .connect(cleanEnv(process.env.MONGODB_URI))
    .then(() => {
        console.log("MongoDB connected successfully");
    })
    .catch((error) => {
        console.error("MongoDB connection error:", error);
    });


// ==========================================
// UPLOAD AADHAAR IMAGE (Cloudinary)
// POST /api/upload/aadhaar   (multipart, field name: "aadhaar")
// ==========================================

app.post("/api/upload/aadhaar", (req, res) => {

    aadhaarUpload.single("aadhaar")(req, res, async (err) => {

        if (err) {

            let message = "Unable to read the file.";

            if (err.code === "LIMIT_FILE_SIZE") {
                message = "Image is too large. Please choose a smaller photo.";
            } else if (err.message === "ONLY_IMAGES") {
                message = "Only JPG, PNG or WEBP images are allowed.";
            }

            return res.status(400).json({ success: false, message });
        }

        if (!req.file) {
            return res.status(400).json({
                success: false,
                message: "Please choose an image."
            });
        }

        if (!process.env.CLOUDINARY_CLOUD_NAME || !process.env.CLOUDINARY_API_KEY || !process.env.CLOUDINARY_API_SECRET) {
            return res.status(500).json({
                success: false,
                message: "Cloudinary is not configured on the server."
            });
        }

        try {

            const result = await new Promise((resolve, reject) => {

                const stream = cloudinary.uploader.upload_stream(
                    {
                        folder: AADHAAR_FOLDER,
                        resource_type: "image"
                    },
                    (error, uploaded) => error ? reject(error) : resolve(uploaded)
                );

                stream.end(req.file.buffer);
            });

            res.status(201).json({
                success: true,
                url: result.secure_url,
                publicId: result.public_id
            });

        } catch (error) {

            console.error("Aadhaar upload error:", error);

            // Cloudinary ka asli error message saath me bhejte hain taaki wajah pata chale
            const reason = error?.message || error?.error?.message || "Unknown error";

            res.status(500).json({
                success: false,
                message: "Image upload failed: " + reason
            });
        }
    });
});


  // ===============================
// ADD STUDENT
// ===============================

app.post("/api/students", async (req, res) => {

    try {

        const data = req.body || {};

        // Ye fields server khud set karta hai, client se nahi aani chahiye
        delete data._id;
        delete data.studentId;
        delete data.createdAt;
        delete data.updatedAt;

        applyAadhaarClean(data);

        if (
            !data.studentName ||
            !data.admissionNumber
        ) {

            return res.status(400).json({
                message:
                    "Student name and admission number are required."
            });

        }


        // ==========================================
        // CHECK DUPLICATE ADMISSION NUMBER
        // ==========================================

        const existingStudent =
            await Student.findOne({
                admissionNumber:
                    data.admissionNumber
            });

        if (existingStudent) {

            return res.status(400).json({
                message:
                    "Admission number already exists."
            });

        }


        // ==========================================
        // GENERATE UNIQUE STUDENT ID
        // ==========================================

        const students = await Student.find(
            {
                studentId: {
                    $regex: /^STD\d+$/
                }
            },
            {
                studentId: 1
            }
        );


        let highestNumber = 0;


        students.forEach(student => {

            const number = parseInt(
                student.studentId.replace("STD", ""),
                10
            );


            if (
                !isNaN(number) &&
                number > highestNumber
            ) {

                highestNumber = number;

            }

        });


        // ==========================================
        // CREATE STUDENT
        // Do admission ek saath aaye to same ID ban sakti hai -
        // duplicate aane par agla number try karo
        // ==========================================

        let student;

        for (let attempt = 1; attempt <= 5; attempt++) {

            const studentId =
                "STD" +
                String(highestNumber + attempt).padStart(4, "0");

            student = new Student({

                ...data,

                studentId

            });

            try {

                await student.save();
                break;

            } catch (saveError) {

                const isIdClash =
                    saveError.code === 11000 &&
                    saveError.keyPattern &&
                    saveError.keyPattern.studentId;

                if (!isIdClash || attempt === 5) throw saveError;
            }
        }


        // ==========================================
        // SUCCESS RESPONSE
        // ==========================================

        res.status(201).json({

            success: true,

            message:
                "Student added successfully.",

            student

        });


    } catch (error) {

        console.error(
            "Add student error:",
            error
        );


        // MongoDB duplicate studentId protection
        if (error.code === 11000) {

            return res.status(409).json({

                success: false,

                message:
                    "Student ID already exists. Please submit again."

            });

        }


        res.status(500).json({

            success: false,

            message:
                "Server error."

        });

    }

});


// ==========================================
// SAVE / UPDATE ATTENDANCE
// ==========================================

app.post("/api/attendance", async (req, res) => {

    try {

        const {
            date,
            className,
            session,
            students,
            isHoliday,
            holidayReason,
            holidayName
        } = req.body;


        if (
            !date ||
            !className ||
            !students ||
            !Array.isArray(students)
        ) {

            return res.status(400).json({
                success: false,
                message:
                    "Date, class and student attendance are required."
            });

        }


        // Holiday handling: agar holiday hai to sabhi students "Holiday" save honge
        const holidayOn = isHoliday === true || isHoliday === "true";

        if (holidayOn && holidayReason === "Festival" && !(holidayName || "").trim()) {

            return res.status(400).json({
                success: false,
                message: "Please enter the festival name."
            });

        }

        const holidayFields = {
            isHoliday: holidayOn,
            holidayReason: holidayOn ? (holidayReason || "Holiday") : "",
            holidayName: holidayOn ? (holidayName || "").trim() : ""
        };

        const finalStudents = holidayOn
            ? students.map(item => ({ ...item, status: "Holiday" }))
            : students;


        // Date ko day ke start par normalize karo
        const attendanceDate =
            new Date(date);

        attendanceDate.setHours(
            0, 0, 0, 0
        );


        // Same class + same date already exists?
        const existingAttendance =
            await Attendance.findOne({
                date: attendanceDate,
                className: className
            });


        if (existingAttendance) {

            // Existing attendance update
            existingAttendance.students =
                finalStudents;

            existingAttendance.session =
                session || "";

            existingAttendance.isHoliday = holidayFields.isHoliday;
            existingAttendance.holidayReason = holidayFields.holidayReason;
            existingAttendance.holidayName = holidayFields.holidayName;

            await existingAttendance.save();


            return res.status(200).json({

                success: true,

                message:
                    "Attendance updated successfully.",

                attendance:
                    existingAttendance

            });

        }


        // New attendance create
        const attendance =
            await Attendance.create({

                date: attendanceDate,

                className,

                session:
                    session || "",

                students: finalStudents,

                ...holidayFields

            });


        res.status(201).json({

            success: true,

            message:
                "Attendance saved successfully.",

            attendance

        });


    } catch (error) {

        console.error(
            "Save attendance error:",
            error
        );


        res.status(500).json({

            success: false,

            message:
                "Unable to save attendance."

        });

    }

});



// ==========================================
// GET ATTENDANCE BY CLASS AND DATE
// ==========================================

app.get(
    "/api/attendance/:className/:date",
    async (req, res) => {

        try {

            const {
                className,
                date
            } = req.params;


            const attendanceDate =
                new Date(date);

            attendanceDate.setHours(
                0,
                0,
                0,
                0
            );


            const attendance =
                await Attendance.findOne({

                    className,

                    date: attendanceDate

                });


            if (!attendance) {

                return res.status(404).json({

                    success: false,

                    message:
                        "Attendance not found."

                });

            }


            res.status(200).json({

                success: true,

                attendance

            });


        } catch (error) {

            console.error(
                "Fetch attendance error:",
                error
            );


            res.status(500).json({

                success: false,

                message:
                    "Unable to fetch attendance."

            });

        }

    }
);



// ==========================================
// GET ALL TEACHERS
// ==========================================

app.get("/api/teachers", async (req, res) => {

    try {

        const teachers = await Teacher
            .find({ status: "active" })
            .select("-password")
            .sort({ createdAt: -1 });


        res.status(200).json({

            success: true,

            count: teachers.length,

            teachers

        });


    } catch (error) {

        console.error(
            "Fetch teachers error:",
            error
        );


        res.status(500).json({

            success: false,

            message: "Unable to fetch teachers."

        });

    }

});


// ==========================================
// GET SINGLE TEACHER
// ==========================================

app.get("/api/teachers/:id", async (req, res) => {

    try {

        const teacher = await Teacher
            .findById(req.params.id);


        if (!teacher) {

            return res.status(404).json({

                success: false,

                message: "Teacher not found."

            });

        }


        res.status(200).json({

            success: true,

            teacher

        });


    } catch (error) {

        console.error(
            "Fetch teacher error:",
            error
        );


        res.status(500).json({

            success: false,

            message: "Unable to fetch teacher."

        });

    }

});


// ==========================================
// UPDATE TEACHER
// ==========================================

app.put("/api/teachers/:id", async (req, res) => {

    try {

        const teacherId = req.params.id;

        const {
            employeeId,
            name,
            fatherName,
            department,
            motherName,
            husbandName,
            email,
            phone,
            gender,
            qualification,
            joiningDate,
            role,
            status,
            assignedClasses,
            permissions,
            profile
        } = req.body;


        // ==========================================
        // FIND TEACHER
        // ==========================================

        const teacher =
            await Teacher.findById(teacherId);


        if (!teacher) {

            return res.status(404).json({

                success: false,

                message:
                    "Teacher not found."

            });

        }


        // ==========================================
        // CHECK DUPLICATE EMAIL
        // ==========================================

        if (
            email &&
            email.toLowerCase() !==
            teacher.email.toLowerCase()
        ) {

            const existingEmail =
                await Teacher.findOne({

                    email:
                        email.toLowerCase(),

                    _id: {
                        $ne:
                            teacherId
                    }

                });


            if (existingEmail) {

                return res.status(400).json({

                    success: false,

                    message:
                        "Another teacher with this email already exists."

                });

            }

        }


        // ==========================================
        // CHECK DUPLICATE EMPLOYEE ID
        // ==========================================

        if (
            employeeId &&
            employeeId !==
            teacher.employeeId
        ) {

            const existingEmployee =
                await Teacher.findOne({

                    employeeId:
                        employeeId,

                    _id: {
                        $ne:
                            teacherId
                    }

                });


            if (existingEmployee) {

                return res.status(400).json({

                    success: false,

                    message:
                        "Another teacher with this Employee ID already exists."

                });

            }

        }


        // ==========================================
        // UPDATE BASIC INFORMATION
        // ==========================================

        if (employeeId !== undefined)
            teacher.employeeId =
                employeeId;


        if (name !== undefined)
            teacher.name =
                name;


        // NEW
        if (fatherName !== undefined)
            teacher.fatherName =
                fatherName;
        


        // NEW
        if (department !== undefined)
            teacher.department =
                department;


        // NEW
        if (motherName !== undefined)
            teacher.motherName =
                motherName;


        // NEW
        if (husbandName !== undefined)
            teacher.husbandName =
                husbandName;


        if (email !== undefined)
            teacher.email =
                email.toLowerCase();


        if (phone !== undefined)
            teacher.phone =
                phone;


        if (gender !== undefined)
            teacher.gender =
                gender;


        if (qualification !== undefined)
            teacher.qualification =
                qualification;


        if (joiningDate !== undefined)
            teacher.joiningDate =
                joiningDate;


        if (role !== undefined)
            teacher.role =
                role;


        if (status !== undefined)
            teacher.status =
                status;


        // ==========================================
        // ASSIGNED CLASSES
        // ==========================================

        if (
            assignedClasses !== undefined
        ) {

            teacher.assignedClasses =
                assignedClasses;

        }


        // ==========================================
        // PERMISSIONS
        // ==========================================

        if (
            permissions &&
            typeof permissions === "object"
        ) {

            teacher.permissions =
                permissions;

        }


        // ==========================================
        // PROFILE
        // ==========================================

        if (
            profile &&
            typeof profile === "object"
        ) {

            // Merge instead of blind overwrite, so fields
            // that already existed but weren't sent this
            // time don't get wiped out.
            teacher.profile = {
                ...(teacher.profile
                    ? (teacher.profile.toObject
                        ? teacher.profile.toObject()
                        : teacher.profile)
                    : {}),
                ...profile
            };

            // IMPORTANT: Mongoose sometimes doesn't detect
            // changes to Mixed-type / nested fields reliably,
            // especially when the path was previously empty
            // or undefined. This forces it to be saved.
            teacher.markModified("profile");

        }


        // ==========================================
        // SAVE
        // ==========================================

        await teacher.save();


        // ==========================================
        // RESPONSE
        // ==========================================

        res.status(200).json({

            success: true,

            message:
                "Teacher details updated successfully.",

            teacher: {

                teacherId:
                    teacher.teacherId,

                employeeId:
                    teacher.employeeId,

                name:
                    teacher.name,

                fatherName:
                    teacher.fatherName,
                department:
                    teacher.department,

                motherName:
                    teacher.motherName,

                husbandName:
                    teacher.husbandName,

                email:
                    teacher.email,

                phone:
                    teacher.phone,

                gender:
                    teacher.gender,

                qualification:
                    teacher.qualification,

                joiningDate:
                    teacher.joiningDate,

                role:
                    teacher.role,

                status:
                    teacher.status,

                assignedClasses:
                    teacher.assignedClasses,

                permissions:
                    teacher.permissions,

                profile:
                    teacher.profile

            }

        });


    } catch (error) {

        console.error(
            "Update teacher error:",
            error
        );


        res.status(500).json({

            success: false,

            message:
                "Unable to update teacher.",

            error:
                error.message

        });

    }

});

// ==========================================
// MULTI-MONTH HELPERS
// One fee transaction can now cover several months
// (e.g. November + January paid together).
// ==========================================

const ACADEMIC_MONTH_ORDER = [
    "April", "May", "June", "July", "August", "September",
    "October", "November", "December", "January", "February", "March"
];

// Saare fee heads jo ek payment me store hote hain.
// NOTE: "tieBalance" aur "beltBalance" LEGACY hain (purane records me tie
// aur belt alag-alag the). Dues calculate karte time ye abhi bhi count hote
// hain, taaki purana data bilkul sahi rahe. Naye / edit kiye records me tie
// + belt ek hi field "tieBeltBalance" me jaate hain.
const PAYMENT_EXTRA_FEE_KEYS = [
    "registrationFee",
    "conveyanceFee",
    "bookFee",
    "stationaryFee",
    "examFee",
    "oneYearExamFee",
    "redCrossFee",
    "scoutFee",
    "oneYearOldBalance",
    "tieBeltBalance",
    "idCardFee",
    "shirtPantBalance",
    // legacy
    "tieBalance",
    "beltBalance"
];

// req.body.additionalFees ko clean karta hai:
//  - har fee head number (>= 0) banta hai
//  - agar koi purana client tieBalance / beltBalance bheje to wo
//    tieBeltBalance me jud jaata hai (legacy fields hamesha 0 save hote hain)
function buildCleanAdditionalFees(input) {

    const source = input && typeof input === "object" ? input : {};

    const clean = {};

    PAYMENT_EXTRA_FEE_KEYS.forEach(key => {
        clean[key] = Math.max(Number(source[key]) || 0, 0);
    });

    clean.tieBeltBalance += clean.tieBalance + clean.beltBalance;
    clean.tieBalance = 0;
    clean.beltBalance = 0;

    return clean;
}

// GET response ke liye: har fee head ek number hota hai (purane records me
// jo fields nahi the wo 0). Legacy tieBalance / beltBalance bhi bheje jaate
// hain taaki frontend purane records ko sahi jod sake.
function formatPaymentFees(fees) {

    const source = fees || {};

    const out = {};

    PAYMENT_EXTRA_FEE_KEYS.forEach(key => {
        out[key] = Number(source[key]) || 0;
    });

    return out;
}

// models/Payment.js me saare fee heads hone chahiye. Agar purana
// Payment.js chal raha hai to Mongoose naye fields (jaise oneYearExamFee,
// idCardFee) chupchap hata deta hai — fee save hi nahi hoti, sirf "paid"
// dikhta hai. Isliye yaha check karte hain aur saaf error dete hain.
function getMissingFeeSchemaKeys() {
    return PAYMENT_EXTRA_FEE_KEYS.filter(
        key => !Payment.schema.path("additionalFees." + key)
    );
}

(function warnIfPaymentModelIsOld() {
    const missing = getMissingFeeSchemaKeys();
    if (missing.length) {
        console.error(
            "⚠️  models/Payment.js PURANA hai — ye fee fields missing hain: " +
            missing.join(", ") +
            ". Naya Payment.js models/ folder me daalo aur server restart karo."
        );
    }
})();

// Accepts months as array / "Nov + Jan" string, or the legacy single
// `month` string. Returns { months: [...sorted, unique, valid], label }.
function normalizeMonths(monthsInput, monthInput) {

    let list = [];

    if (Array.isArray(monthsInput)) {
        list = monthsInput;
    } else if (typeof monthsInput === "string" && monthsInput.trim()) {
        list = monthsInput.split(/[+,&]/);
    }

    if (!list.length && monthInput) {
        list = String(monthInput).split(/[+,&]/);
    }

    const valid = [];

    list.forEach(raw => {
        const name = String(raw || "").trim().toLowerCase();
        if (!name) return;

        const found = ACADEMIC_MONTH_ORDER.find(
            m => m.toLowerCase() === name || m.slice(0, 3).toLowerCase() === name.slice(0, 3) && name.length <= 4
        );

        if (found && !valid.includes(found)) {
            valid.push(found);
        }
    });

    valid.sort(
        (a, b) => ACADEMIC_MONTH_ORDER.indexOf(a) - ACADEMIC_MONTH_ORDER.indexOf(b)
    );

    return {
        months: valid,
        label: valid.join(" + ")
    };
}

// Re-computes the stored running dueAmount of every payment of a
// student with the same ledger formula fee-details.html uses
// (previous due + monthly fee + extra fees + RTE fee - paid).
// Returns the final due.
async function recomputeStudentDues(studentId) {

    const allPayments = await Payment.find({ studentId }).sort({
        paymentDate: 1,
        _id: 1
    });

    let runningDue = 0;
    const updates = [];

    allPayments.forEach(p => {

        const fees = p.additionalFees || {};

        let extraTotal = 0;

        PAYMENT_EXTRA_FEE_KEYS.forEach(key => {
            extraTotal += Number(fees[key]) || 0;
        });

        extraTotal += Number(p.transactionId) || 0;

        runningDue = Math.max(
            runningDue +
            (Number(p.monthlyFee) || 0) +
            extraTotal -
            (Number(p.amount) || 0),
            0
        );

        updates.push({
            updateOne: {
                filter: { _id: p._id },
                update: { $set: { dueAmount: runningDue } }
            }
        });
    });

    if (updates.length) {
        await Payment.bulkWrite(updates);
    }

    return runningDue;
}


app.post("/api/payments", async (req, res) => {
    try {

        const {
    studentMongoId,
    monthlyFee,
    amount,
    month,
    months,
    paymentDate,
    paymentMode,
    transactionId,
    additionalFees = {}
} = req.body;


        // ==========================================
        // FIND STUDENT
        // ==========================================

        const student = await Student.findById(studentMongoId);

        if (!student) {
            return res.status(404).json({
                success: false,
                message: "Student not found."
            });
        }


        // ==========================================
        // VALIDATE MONTHLY FEE & PAYMENT
        // ==========================================

        const monthlyFeeNumber = Number(monthlyFee) || 0;
        const paidNumber = Number(amount) || 0;

        if (monthlyFeeNumber < 0 || paidNumber < 0) {
            return res.status(400).json({
                success: false,
                message: "Fee and payment cannot be negative."
            });
        }

        const monthInfo = normalizeMonths(months, month);

        if (!monthInfo.months.length) {
            return res.status(400).json({
                success: false,
                message: "Please select at least one month."
            });
        }


        // ==========================================
        // EXTRA FEES
        // ==========================================

        const cleanFees = buildCleanAdditionalFees(additionalFees);

        const missingFeeFields = getMissingFeeSchemaKeys();

        if (missingFeeFields.length) {
            return res.status(500).json({
                success: false,
                message:
                    "models/Payment.js update nahi hua (missing: " +
                    missingFeeFields.join(", ") +
                    "). Naya Payment.js daal kar server restart karo."
            });
        }

        // ==========================================
        // FIND PREVIOUS PAYMENTS
        // ==========================================

        const previousPayments = await Payment.find({
            studentId: student.studentId
        }).sort({
            paymentDate: 1,
            createdAt: 1
        });


        // ==========================================
        // CALCULATE PREVIOUS OUTSTANDING DUE
        // ==========================================

        let previousDue = 0;

        previousPayments.forEach(payment => {

            const fee =
                Number(payment.monthlyFee) || 0;

            const paid =
                Number(payment.amount) || 0;

            previousDue += fee - paid;

            // Never allow negative due
            if (previousDue < 0) {
                previousDue = 0;
            }
        });


        // ==========================================
        // CURRENT PAYMENT
        // ==========================================

        // Current payment first clears previous due.

        const amountUsedForPreviousDue =
            Math.min(
                paidNumber,
                previousDue
            );

        const remainingPayment =
            paidNumber -
            amountUsedForPreviousDue;


        // ==========================================
        // CURRENT MONTH DUE
        // ==========================================

        const currentMonthDue =
            Math.max(
                monthlyFeeNumber -
                remainingPayment,
                0
            );


        // ==========================================
        // TOTAL OUTSTANDING DUE
        // ==========================================

        const totalDueAfterPayment =
            Math.max(
                previousDue +
                monthlyFeeNumber -
                paidNumber,
                0
            );


        // ==========================================
        // CREATE PAYMENT
        // ==========================================

        const payment = await Payment.create({

            // --------------------------------------
            // STUDENT DETAILS
            // --------------------------------------

            studentId:
                student.studentId,

            studentName:
                student.studentName,

            fatherName:
                student.fatherName ||
                student.father?.name ||
                "",

            rollNumber:
                student.rollNumber ||
                "",

            className:
                student.academic?.class ||
                "",

            admissionNumber:
                student.admissionNumber ||
                "",


            // --------------------------------------
            // MONTHLY FEE
            // --------------------------------------

            monthlyFee:
                monthlyFeeNumber,

            amount:
                paidNumber,

            dueAmount:
                totalDueAfterPayment,

            month:
                monthInfo.label,

            months:
                monthInfo.months,

            paymentDate:
                paymentDate
                    ? new Date(paymentDate)
                    : new Date(),

            paymentMode:
                paymentMode || "Cash",

            transactionId:
                transactionId || "",


            // --------------------------------------
            // ADDITIONAL FEES
            // --------------------------------------

            additionalFees: cleanFees
        });


        // Keep every stored dueAmount in sync with the ledger
        // (handles back-dated / multi-month entries correctly).
        const ledgerDue = await recomputeStudentDues(student.studentId);

        const savedPayment = await Payment.findById(payment._id);


        // ==========================================
        // RESPONSE
        // ==========================================

        res.status(201).json({

            success: true,

            message:
                "Fee payment submitted successfully.",

            payment: savedPayment || payment,

            previousDue,

            amountUsedForPreviousDue,

            remainingPayment,

            currentMonthDue,

            totalDue:
                ledgerDue
        });


    } catch (error) {

        console.error(
            "Payment submit error:",
            error
        );

        res.status(500).json({

            success: false,

            message:
                "Unable to submit payment.",
            
            error:
                error.message
        });
    }
});

// ==========================================
// EDIT / UPDATE A SUBMITTED PAYMENT (transaction)
// PUT /api/payments/:paymentId
// fee-details.html ka "Edit" button isi route ko call karta hai
// ==========================================

app.put("/api/payments/:paymentId", async (req, res) => {

    try {

        const { paymentId } = req.params;

        if (!mongoose.Types.ObjectId.isValid(paymentId)) {
            return res.status(400).json({
                success: false,
                message: "Invalid payment id."
            });
        }

        const payment = await Payment.findById(paymentId);

        if (!payment) {
            return res.status(404).json({
                success: false,
                message: "Payment record not found."
            });
        }

        const {
            monthlyFee,
            amount,
            month,
            months,
            paymentDate,
            paymentMode,
            transactionId,
            additionalFees = {}
        } = req.body;

        const monthlyFeeNumber = Number(monthlyFee) || 0;
        const paidNumber = Number(amount) || 0;

        if (monthlyFeeNumber < 0 || paidNumber < 0) {
            return res.status(400).json({
                success: false,
                message: "Fee and payment cannot be negative."
            });
        }

        const monthInfo = normalizeMonths(months, month);

        if (!monthInfo.months.length) {
            return res.status(400).json({
                success: false,
                message: "Please select at least one month."
            });
        }

        let newDate = payment.paymentDate;

        if (paymentDate) {
            const parsed = new Date(paymentDate);
            if (isNaN(parsed.getTime())) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid payment date."
                });
            }
            newDate = parsed;
        }

        const cleanFees = buildCleanAdditionalFees(additionalFees);

        const missingFeeFields = getMissingFeeSchemaKeys();

        if (missingFeeFields.length) {
            return res.status(500).json({
                success: false,
                message:
                    "models/Payment.js update nahi hua (missing: " +
                    missingFeeFields.join(", ") +
                    "). Naya Payment.js daal kar server restart karo."
            });
        }

        payment.monthlyFee = monthlyFeeNumber;
        payment.amount = paidNumber;
        payment.month = monthInfo.label;
        payment.months = monthInfo.months;
        payment.paymentDate = newDate;
        payment.paymentMode = paymentMode || "Cash";
        payment.transactionId = transactionId || "";
        payment.additionalFees = cleanFees;

        await payment.save();


        // Is student ke saare payments ka stored dueAmount dobara calculate
        const runningDue = await recomputeStudentDues(payment.studentId);

        const updatedPayment = await Payment.findById(paymentId);

        res.status(200).json({
            success: true,
            message: "Payment updated successfully.",
            payment: updatedPayment,
            totalDue: runningDue
        });

    } catch (error) {

        console.error("Payment update error:", error);

        res.status(500).json({
            success: false,
            message: "Unable to update payment.",
            error: error.message
        });

    }

});


app.get("/api/extra-classes", async (req, res) => {
    try {
        const classes = await ExtraClass.find()
            .sort({ className: 1 });
 
        res.json({
            success: true,
            classes
        });
 
    } catch (error) {
        console.error("Fetch extra classes error:", error);
 
        res.status(500).json({
            success: false,
            message: "Unable to fetch classes."
        });
    }
});
 
 
// ==========================================
// CREATE EXTRA CLASS
// ==========================================
 
app.post("/api/extra-classes", async (req, res) => {
    try {
        const { className, academicYear, description } = req.body;
 
        if (!className || !className.trim()) {
            return res.status(400).json({
                success: false,
                message: "Class name is required."
            });
        }
 
        const existingClass = await ExtraClass.findOne({
            className: className.trim()
        });
 
        if (existingClass) {
            return res.status(400).json({
                success: false,
                message: "This class already exists."
            });
        }
 
        const newClass = await ExtraClass.create({
            className: className.trim(),
            academicYear: (academicYear || "").trim(),
            description: (description || "").trim(),
            students: []
        });
 
        res.status(201).json({
            success: true,
            message: "Class created successfully.",
            class: newClass
        });
 
    } catch (error) {
        console.error("Create extra class error:", error);
 
        res.status(500).json({
            success: false,
            message: "Unable to create class."
        });
    }
});
 
 
// ==========================================
// GET SINGLE CLASS (with its students)
// ==========================================
 
app.get("/api/extra-classes/:id", async (req, res) => {
    try {
        const extraClass = await ExtraClass.findById(req.params.id);
 
        if (!extraClass) {
            return res.status(404).json({
                success: false,
                message: "Class not found."
            });
        }
 
        res.json({
            success: true,
            class: extraClass
        });
 
    } catch (error) {
        console.error("Get extra class error:", error);
 
        res.status(500).json({
            success: false,
            message: "Unable to fetch class."
        });
    }
});
 
 
// ==========================================
// UPDATE CLASS
// ==========================================
 
app.put("/api/extra-classes/:id", async (req, res) => {
    try {
        const { className, academicYear, description } = req.body;
 
        const extraClass = await ExtraClass.findById(req.params.id);
 
        if (!extraClass) {
            return res.status(404).json({
                success: false,
                message: "Class not found."
            });
        }
 
        if (className && className.trim()) {
            extraClass.className = className.trim();
        }
 
        if (academicYear !== undefined) {
            extraClass.academicYear = academicYear;
        }
 
        if (description !== undefined) {
            extraClass.description = description;
        }
 
        await extraClass.save();
 
        res.json({
            success: true,
            message: "Class updated successfully.",
            class: extraClass
        });
 
    } catch (error) {
        console.error("Update extra class error:", error);
 
        res.status(500).json({
            success: false,
            message: "Unable to update class."
        });
    }
});
 
 
// ==========================================
// DELETE CLASS
// ==========================================
 
app.delete("/api/extra-classes/:id", async (req, res) => {
    try {
        const extraClass = await ExtraClass.findByIdAndDelete(req.params.id);
 
        if (!extraClass) {
            return res.status(404).json({
                success: false,
                message: "Class not found."
            });
        }
 
        res.json({
            success: true,
            message: "Class deleted successfully."
        });
 
    } catch (error) {
        console.error("Delete extra class error:", error);
 
        res.status(500).json({
            success: false,
            message: "Unable to delete class."
        });
    }
});
 
 
// ==========================================
// helper: build a student object from req.body
// (keeps the ADD and UPDATE routes in sync so no
// field, including penNumber/aadharNumber/email,
// is ever silently dropped)
// ==========================================
 
// Fixed term keys used everywhere marks are stored (same as Syllabus)
const MARK_TERM_KEYS = [
    "unit1",
    "unit2",
    "halfYearly",
    "unit3",
    "unit4",
    "annual"
];

// Cleans one term's array of {subject, maxMarks, obtainedMarks} rows.
function cleanMarkRows(rows) {
    if (!Array.isArray(rows)) return [];

    return rows
        .filter((row) => row && row.subject && row.subject.toString().trim())
        .map((row) => ({
            subject: row.subject.toString().trim(),
            maxMarks: Number(row.maxMarks) || 0,
            obtainedMarks: Number(row.obtainedMarks) || 0
        }));
}

// Builds the full "marks" object ({unit1: [...], unit2: [...], ...}) from
// whatever the front-end sent, and keeps every term in sync: if a subject
// appears in ANY term but is missing from another term, it is added there
// too (with 0/0) so every term always shows the same subject list.
function buildMarksPayload(rawMarks) {
    const marks = {};
    const allSubjects = [];

    MARK_TERM_KEYS.forEach((key) => {
        const rows = cleanMarkRows(rawMarks && rawMarks[key]);
        marks[key] = rows;

        rows.forEach((row) => {
            if (!allSubjects.includes(row.subject)) {
                allSubjects.push(row.subject);
            }
        });
    });

    MARK_TERM_KEYS.forEach((key) => {
        const existingSubjects = marks[key].map((row) => row.subject);

        allSubjects.forEach((subject) => {
            if (!existingSubjects.includes(subject)) {
                marks[key].push({
                    subject,
                    maxMarks: 0,
                    obtainedMarks: 0
                });
            }
        });
    });

    return marks;
}

function buildStudentPayload(body) {
    return {
        name: body.name || "",
        fatherName: body.fatherName || "",
        motherName: body.motherName || "",
        fatherOccupation: body.fatherOccupation || "",
        phone: body.phone || "",
        alternatePhone: body.alternatePhone || "",
 
        rollNumber: body.rollNumber || "",
        srNumber: body.srNumber || "",
        admissionNumber: body.admissionNumber || "",
 
        penNumber: body.penNumber || "",
        aadharNumber: body.aadharNumber || "",
        email: (body.email || "").trim().toLowerCase(),
 
        caste: body.caste || "",
        category: body.category || "",
        studentClass: body.studentClass || "",
 
        dob: formatDOB(body.dob),
        gender: body.gender || "",
        address: body.address || "",
 
        monthlyFee: Number(body.monthlyFee) || 0,
        registrationFee: Number(body.registrationFee) || 0,
        conveyanceFee: Number(body.conveyanceFee) || 0,
        bookFee: Number(body.bookFee) || 0,
        stationaryFee: Number(body.stationaryFee) || 0,
        examFee: Number(body.examFee) || 0,
 
        marks: buildMarksPayload(body.marks),
 
        unitTest1: Number(body.unitTest1) || 0,
        unitTest2: Number(body.unitTest2) || 0,
        halfYearly: Number(body.halfYearly) || 0,
        annualExam: Number(body.annualExam) || 0,
        totalMarks: Number(body.totalMarks) || 0,
        percentage: Number(body.percentage) || 0,
        result: body.result || "",
        grade: body.grade || "",
        remarks: body.remarks || "",
 
        attendance: Number(body.attendance) || 0,
        scholarship: body.scholarship || "",
        transport: body.transport || ""
    };
}
 
 
// ==========================================
// ADD STUDENT TO CLASS
// ==========================================
 
app.post("/api/extra-classes/:classId/students", async (req, res) => {
    try {
        const extraClass = await ExtraClass.findById(req.params.classId);
 
        if (!extraClass) {
            return res.status(404).json({
                success: false,
                message: "Extra class not found."
            });
        }
 
        const studentData = buildStudentPayload(req.body);
 
        if (!studentData.name.trim()) {
            return res.status(400).json({
                success: false,
                message: "Student name is required."
            });
        }
 
        // Basic Aadhar sanity check (optional field, 12 digits if provided)
        if (
            studentData.aadharNumber &&
            !/^\d{12}$/.test(studentData.aadharNumber)
        ) {
            return res.status(400).json({
                success: false,
                message: "Aadhar number must be exactly 12 digits."
            });
        }
 
        extraClass.students.push(studentData);
 
        await extraClass.save();
 
        const addedStudent =
            extraClass.students[extraClass.students.length - 1];
 
        res.status(201).json({
            success: true,
            message: "Student added successfully.",
            student: addedStudent,
            class: extraClass
        });
 
    } catch (error) {
        console.error("Add student error:", error);
 
        res.status(500).json({
            success: false,
            message: "Unable to add student."
        });
    }
});
 
 
// ==========================================
// UPDATE STUDENT
// ==========================================
 
app.put("/api/extra-classes/:classId/students/:studentId", async (req, res) => {
    try {
        const extraClass = await ExtraClass.findById(req.params.classId);
 
        if (!extraClass) {
            return res.status(404).json({
                success: false,
                message: "Extra class not found."
            });
        }
 
        const student = extraClass.students.id(req.params.studentId);
 
        if (!student) {
            return res.status(404).json({
                success: false,
                message: "Student not found."
            });
        }
 
        const studentData = buildStudentPayload(req.body);
 
        if (
            studentData.aadharNumber &&
            !/^\d{12}$/.test(studentData.aadharNumber)
        ) {
            return res.status(400).json({
                success: false,
                message: "Aadhar number must be exactly 12 digits."
            });
        }
 
        Object.assign(student, studentData);
 
        await extraClass.save();
 
        res.json({
            success: true,
            message: "Student updated successfully.",
            student
        });
 
    } catch (error) {
        console.error("Update student error:", error);
 
        res.status(500).json({
            success: false,
            message: "Unable to update student."
        });
    }
});
 
 
// ==========================================
// DELETE STUDENT
// ==========================================
 
app.delete("/api/extra-classes/:classId/students/:studentId", async (req, res) => {
    try {
        const extraClass = await ExtraClass.findById(req.params.classId);
 
        if (!extraClass) {
            return res.status(404).json({
                success: false,
                message: "Extra class not found."
            });
        }
 
        const student = extraClass.students.id(req.params.studentId);
 
        if (!student) {
            return res.status(404).json({
                success: false,
                message: "Student not found."
            });
        }
 
        student.deleteOne();
 
        await extraClass.save();
 
        res.json({
            success: true,
            message: "Student deleted successfully."
        });
 
    } catch (error) {
        console.error("Delete student error:", error);
 
        res.status(500).json({
            success: false,
            message: "Unable to delete student."
        });
    }
});


// ==========================================
// FEE YEARS
// Har promotion par student ka naya "fee saal" shuru hota hai.
// Purane saal ki payments chhupti hain (year select karke dekh / PDF
// download kar sakte hain), sirf bacha hua balance aage carry hota hai.
// Ledger ek hi chain hai, isliye due ka hisaab kabhi nahi badalta.
// ==========================================

const IST_OFFSET_MS = 330 * 60 * 1000;
const utcDayKey = d => new Date(d).toISOString().slice(0, 10);
const istDayKey = d => new Date(new Date(d).getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);

// Payment date (din) promotion ke din ke baad -> naya saal.
// Usi din ki payment: promotion ke baad entry hui ho to naya saal.
function paymentIsAfterCut(payment, cut) {
    const payDay = utcDayKey(payment.paymentDate || payment.createdAt || Date.now());
    const cutDay = istDayKey(cut);
    if (payDay !== cutDay) return payDay > cutDay;
    return new Date(payment.createdAt || 0) >= new Date(cut);
}

function paymentLedgerDelta(p) {
    const fees = p.additionalFees || {};
    let extraTotal = 0;
    PAYMENT_EXTRA_FEE_KEYS.forEach(key => {
        extraTotal += Number(fees[key]) || 0;
    });
    extraTotal += Number(p.transactionId) || 0; // RTE fee (purana tareeka)
    return { charge: (Number(p.monthlyFee) || 0) + extraTotal, paid: Number(p.amount) || 0 };
}

/**
 * payments: date + _id order me sorted (lean objects).
 * Har payment par `feeYear` set karta hai aur years ki list deta hai.
 */
async function buildStudentFeeYears(studentId, payments) {
    const [student, records] = await Promise.all([
        Student.findOne({ studentId }).select("academic").lean(),
        PromotionRecord.find({ studentId }).sort({ promotedAt: 1 }).lean()
    ]);

    // Promote ke turant baad Demote = promotion "undo"
    const cuts = [];
    records.forEach(r => {
        if (r.action === "demote") cuts.pop();
        else cuts.push(r);
    });

    const years = [];
    let start = null;
    cuts.forEach((r, i) => {
        years.push({
            key: "y" + (i + 1),
            className: r.fromClass || "",
            session: r.session || "",
            start,
            end: r.promotedAt,
            current: false
        });
        start = r.promotedAt;
    });
    years.push({
        key: "current",
        className: student?.academic?.class || "",
        session: student?.academic?.session || "",
        start,
        end: null,
        current: true
    });

    years.forEach(y => {
        y.openingDue = 0;
        y.closingDue = 0;
        y.totalCharged = 0;
        y.totalPaid = 0;
        y.count = 0;
    });

    let running = 0;
    let lastIdx = -1;
    payments.forEach(p => {
        let idx = 0;
        while (idx < years.length - 1 && paymentIsAfterCut(p, years[idx].end)) idx++;
        p.feeYear = years[idx].key;

        // jin saalon me koi payment nahi, unka opening/closing = running
        for (let k = lastIdx + 1; k <= idx; k++) {
            years[k].openingDue = running;
            years[k].closingDue = running;
        }
        lastIdx = Math.max(lastIdx, idx);

        const { charge, paid } = paymentLedgerDelta(p);
        running = Math.max(running + charge - paid, 0);
        years[idx].totalCharged += charge;
        years[idx].totalPaid += paid;
        years[idx].count += 1;
        years[idx].closingDue = running;
    });
    for (let k = lastIdx + 1; k < years.length; k++) {
        years[k].openingDue = running;
        years[k].closingDue = running;
    }

    return years;
}

app.get("/api/payments/student/:studentId", async (req, res) => {

    try {

        const payments = await Payment
            .find({
                studentId: req.params.studentId
            })
            .sort({
                paymentDate: 1,
                _id: 1
            })
            .lean();

        // Make sure additionalFees are included
        const formattedPayments = payments.map(payment => ({
            ...payment,

            additionalFees: formatPaymentFees(payment.additionalFees)
        }));

        const years = await buildStudentFeeYears(req.params.studentId, formattedPayments);

        res.json({
            success: true,
            payments: formattedPayments,
            years
        });

    } catch (error) {

        console.error(
            "Fetch payments error:",
            error
        );

        res.status(500).json({
            success: false,
            message: "Unable to fetch payments."
        });

    }

});

// ==========================================
// YEAR-WISE FEE PDF (mobile app ke liye)
// App pehle POST .../pdf-link se 5 minute ka link leta hai, phir
// phone ke browser me /files/fee-pdf?t=... khol kar PDF download hoti hai.
// ==========================================

const FEE_PDF_LABELS = {
    registrationFee: "Registration Fee",
    conveyanceFee: "Ptm no attendance fee",
    bookFee: "Book Fee",
    stationaryFee: "Late Fine Fee",
    examFee: "Exam Fee",
    oneYearExamFee: "One Year Exam Fee",
    redCrossFee: "Diary Fee",
    scoutFee: "Old Balance",
    oneYearOldBalance: "One Year Old Balance",
    tieBeltBalance: "Tie & Belt Balance",
    idCardFee: "I-Card Fee",
    shirtPantBalance: "Shirt/Pant Balance",
    tieBalance: "Tie Balance",
    beltBalance: "Belt Balance"
};

app.post("/api/payments/student/:studentId/pdf-link", async (req, res) => {
    try {
        const studentId = String(req.params.studentId || "");
        const year = String(req.body?.year || "current").slice(0, 20);
        const exists = await Student.exists({ studentId });
        if (!exists) {
            return res.status(404).json({ success: false, message: "Student not found." });
        }
        const token = createDownloadToken({ kind: "fee-pdf", studentId, year });
        res.json({ success: true, path: "/files/fee-pdf?t=" + encodeURIComponent(token) });
    } catch (error) {
        console.error("FEE PDF LINK ERROR:", error);
        res.status(500).json({ success: false, message: "Unable to create download link." });
    }
});

app.get("/files/fee-pdf", async (req, res) => {
    try {
        const info = verifyToken(String(req.query.t || ""));
        if (!info || info.role !== "download" || info.kind !== "fee-pdf") {
            return res.status(401).send("This download link has expired. Please tap Download again in the app.");
        }

        const student = await Student.findOne({ studentId: info.studentId }).lean();
        if (!student) return res.status(404).send("Student not found.");

        const payments = (await Payment.find({ studentId: info.studentId }).sort({ paymentDate: 1, _id: 1 }).lean())
            .map(p => ({ ...p, additionalFees: formatPaymentFees(p.additionalFees) }));
        const years = await buildStudentFeeYears(info.studentId, payments);
        const year = years.find(y => y.key === info.year) || years[years.length - 1];

        // running balance poore ledger par, phir sirf us saal ki rows
        let running = 0;
        const rows = [];
        payments.forEach(p => {
            const { charge, paid } = paymentLedgerDelta(p);
            const before = running;
            running = Math.max(running + charge - paid, 0);
            if (p.feeYear !== year.key) return;
            const fees = p.additionalFees || {};
            const extras = Object.keys(FEE_PDF_LABELS)
                .filter(k => (Number(fees[k]) || 0) > 0)
                .map(k => `${FEE_PDF_LABELS[k]}: Rs ${Number(fees[k])}`);
            if ((Number(p.transactionId) || 0) > 0) extras.push(`RTE Exam Fee: Rs ${Number(p.transactionId)}`);
            rows.push({ p, before, after: running, charge, paid, extras });
        });

        const rs = v => "Rs " + (Number(v) || 0).toLocaleString("en-IN");
        const d2 = n => String(n).padStart(2, "0");
        const fmt = v => {
            if (!v) return "-";
            const d = new Date(new Date(v).getTime() + IST_OFFSET_MS);
            return `${d2(d.getUTCDate())}/${d2(d.getUTCMonth() + 1)}/${d.getUTCFullYear()}`;
        };
        const yearTitle = [year.className ? `Class ${String(year.className).replace(/^class\s*/i, "")}` : "", year.session]
            .filter(Boolean).join(" ") + (year.current ? " (Current Year)" : "");

        const fileName = `Fee_Record_${(student.studentName || "Student").replace(/[^\w]+/g, "_")}_${student.studentId}_${(year.current ? "Current" : (year.className || year.key) + "_" + (year.session || "")).replace(/[^\w-]+/g, "_")}.pdf`;

        res.setHeader("Content-Type", "application/pdf");
        res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);

        const doc = new PDFDocument({ size: "A4", layout: "landscape", margin: 30, bufferPages: true });
        doc.pipe(res);

        const W = doc.page.width;
        const H = doc.page.height;
        const mx = 30;
        const RED = "#c82828";
        const DARK = "#1e1e1e";
        const MUTED = "#82828f";
        const GREEN = "#2b7a3a";

        doc.fillColor(RED).font("Helvetica-Bold").fontSize(20).text("SUN SHINE JUNIOR HIGH SCHOOL", mx, 26, { width: W - mx * 2, align: "center" });
        doc.fillColor(DARK).font("Helvetica").fontSize(9)
            .text("20 Futa Road, Mohaila Garhi Nai Aabadi Pilkhuwa Hapur, Uttar Pradesh-245304", { width: W - mx * 2, align: "center" })
            .text("Mobile No. - +91 87917-64372 | 93895-17220  |  sunshinejuniorhighschool.com", { width: W - mx * 2, align: "center" });
        doc.moveDown(0.6).font("Helvetica-Bold").fontSize(13)
            .text(`YEARLY FEE RECORD - ${yearTitle.toUpperCase()}`, { width: W - mx * 2, align: "center" });
        let y = doc.y + 4;
        doc.moveTo(mx, y).lineTo(W - mx, y).lineWidth(1).strokeColor(RED).stroke();

        // student details
        y += 10;
        const details = [
            ["Student Name", student.studentName || "-"],
            ["Student ID", student.studentId || "-"],
            ["Class (this year)", year.className || student.academic?.class || "-"],
            ["Session", year.session || "-"],
            ["Roll No", student.rollNumber || "-"],
            ["Admission No", student.admissionNumber || "-"],
            ["Father's Name", student.father?.name || "-"],
            ["Transactions", String(rows.length)]
        ];
        const colW = (W - mx * 2) / 4;
        details.forEach((item, i) => {
            const cx = mx + (i % 4) * colW;
            const cy = y + Math.floor(i / 4) * 26;
            doc.font("Helvetica").fontSize(7.5).fillColor(MUTED).text(item[0].toUpperCase(), cx, cy, { width: colW - 8 });
            doc.font("Helvetica-Bold").fontSize(10).fillColor(DARK).text(String(item[1]), cx, cy + 10, { width: colW - 8, lineBreak: false, ellipsis: true });
        });
        y += 58;

        // summary boxes
        const totalCharged = rows.reduce((s, r) => s + r.charge, 0);
        const totalPaid = rows.reduce((s, r) => s + r.paid, 0);
        const boxes = [
            ["Previous Year Balance", rs(year.openingDue), year.openingDue > 0 ? RED : DARK],
            ["Total Charged", rs(totalCharged), DARK],
            ["Total Paid", rs(totalPaid), GREEN],
            ["Balance Due", rs(year.closingDue), year.closingDue > 0 ? RED : GREEN]
        ];
        const gap = 10;
        const bw = (W - mx * 2 - gap * 3) / 4;
        boxes.forEach((b, i) => {
            const bx = mx + i * (bw + gap);
            doc.roundedRect(bx, y, bw, 40, 6).lineWidth(0.6).fillAndStroke("#fcf9f4", "#d2d2dc");
            doc.font("Helvetica").fontSize(7.5).fillColor(MUTED).text(b[0].toUpperCase(), bx + 10, y + 8);
            doc.font("Helvetica-Bold").fontSize(14).fillColor(b[2]).text(b[1], bx + 10, y + 20);
        });
        y += 56;

        // table
        const cols = [
            { h: "#", w: 22, a: "center" },
            { h: "Date", w: 58 },
            { h: "Month(s)", w: 90 },
            { h: "Prev. Balance", w: 64, a: "right" },
            { h: "Monthly Fee", w: 60, a: "right" },
            { h: "Extra Fees (itemised)", w: 190 },
            { h: "Total Charge", w: 62, a: "right" },
            { h: "Paid", w: 58, a: "right" },
            { h: "Balance", w: 58, a: "right" },
            { h: "Mode", w: 50 }
        ];
        const scale = (W - mx * 2) / cols.reduce((s, c) => s + c.w, 0);
        let cx = mx;
        cols.forEach(c => { c.w *= scale; c.x = cx; cx += c.w; });

        const header = () => {
            doc.rect(mx, y, W - mx * 2, 18).fill(RED);
            doc.font("Helvetica-Bold").fontSize(8).fillColor("#ffffff");
            cols.forEach(c => doc.text(c.h, c.x + 3, y + 5, { width: c.w - 6, align: c.a || "left", lineBreak: false }));
            y += 18;
        };
        const bottom = H - 40;
        header();

        if (!rows.length) {
            doc.font("Helvetica-Oblique").fontSize(10).fillColor(MUTED)
                .text("No transactions in this year yet.", mx, y + 10, { width: W - mx * 2, align: "center" });
            y += 30;
        }

        rows.forEach((r, i) => {
            const extraText = r.extras.length ? r.extras.join(", ") : "-";
            doc.font("Helvetica").fontSize(8);
            const monthsText = r.p.month || (r.p.months || []).join(" + ") || "-";
            const rowH = Math.max(
                doc.heightOfString(extraText, { width: cols[5].w - 6 }),
                doc.heightOfString(monthsText, { width: cols[2].w - 6 }),
                10
            ) + 8;
            if (y + rowH > bottom) {
                doc.addPage({ size: "A4", layout: "landscape", margin: 30 });
                y = 30;
                header();
            }
            if (i % 2 === 0) doc.rect(mx, y, W - mx * 2, rowH).fill("#faf6f0");
            const cells = [
                String(i + 1), fmt(r.p.paymentDate), monthsText, rs(r.before), rs(r.p.monthlyFee),
                extraText, rs(r.charge), rs(r.paid), rs(r.after), r.p.paymentMode || "Cash"
            ];
            cells.forEach((t, k) => {
                const c = cols[k];
                const color = k === 7 ? GREEN : k === 8 ? (r.after > 0 ? RED : GREEN) : DARK;
                doc.font(k === 7 || k === 8 ? "Helvetica-Bold" : "Helvetica").fontSize(8).fillColor(color)
                    .text(t, c.x + 3, y + 4, { width: c.w - 6, align: c.a || "left" });
            });
            y += rowH;
        });

        if (y + 24 > bottom) {
            doc.addPage({ size: "A4", layout: "landscape", margin: 30 });
            y = 30;
        }
        doc.moveTo(mx, y).lineTo(W - mx, y).lineWidth(0.8).strokeColor(DARK).stroke();
        y += 6;
        doc.font("Helvetica-Bold").fontSize(9).fillColor(DARK).text("TOTAL", cols[5].x + 3, y);
        doc.text(rs(totalCharged), cols[6].x + 3, y, { width: cols[6].w - 6, align: "right" });
        doc.fillColor(GREEN).text(rs(totalPaid), cols[7].x + 3, y, { width: cols[7].w - 6, align: "right" });
        doc.fillColor(year.closingDue > 0 ? RED : GREEN).text(rs(year.closingDue), cols[8].x + 3, y, { width: cols[8].w - 6, align: "right" });

        const generatedOn = fmt(new Date());
        const range = doc.bufferedPageRange();
        for (let i = range.start; i < range.start + range.count; i++) {
            doc.switchToPage(i);
            doc.page.margins.bottom = 0;
            doc.font("Helvetica").fontSize(7.5).fillColor(MUTED)
                .text(`System-generated fee record - ${student.studentName} (${student.studentId}) - Generated on ${generatedOn}`, mx, H - 22, { lineBreak: false });
            doc.text(`Page ${i - range.start + 1} of ${range.count}`, W - mx - 80, H - 22, { width: 80, align: "right", lineBreak: false });
        }

        doc.end();
    } catch (error) {
        console.error("FEE PDF ERROR:", error);
        if (!res.headersSent) res.status(500).send("Unable to generate fee PDF.");
        else res.end();
    }
});

// ==========================================
// RESET TEACHER PASSWORD
// (Plaintext — admin can view/reset from the profile page.)
// ==========================================

app.put("/api/teachers/:id/reset-password", async (req, res) => {

    try {

        const { newPassword } = req.body;

        if (!newPassword || newPassword.trim().length < 6) {

            return res.status(400).json({
                success: false,
                message: "New password must be at least 6 characters."
            });

        }

        const teacher = await Teacher.findById(req.params.id);

        if (!teacher) {

            return res.status(404).json({
                success: false,
                message: "Teacher not found."
            });

        }

        teacher.password = newPassword.trim();

        await teacher.save();

        res.status(200).json({
            success: true,
            message: "Password reset successfully."
        });

    } catch (error) {

        console.error("Reset teacher password error:", error);

        res.status(500).json({
            success: false,
            message: "Unable to reset password."
        });

    }

});

// ==========================================
// GET ALL STUDENTS
// ==========================================

app.get("/api/students", async (req, res) => {

    try {

        const students = await Student
            .find()
            .sort({ createdAt: -1 });


        res.status(200).json({

            success: true,

            count: students.length,

            students: students

        });

    } catch (error) {

        console.error("Fetch students error:", error);

        res.status(500).json({

            success: false,

            message: "Unable to fetch students."

        });

    }

});


// ==========================================
// UPDATE COMPLETE STUDENT
// ==========================================

app.put("/api/students/:id", async (req, res) => {

    try {

        const studentId = req.params.id;

        const updatedData = req.body;


        // Check student exists
        const student = await Student.findById(studentId);

        if (!student) {

            return res.status(404).json({
                success: false,
                message: "Student not found."
            });

        }


        // Prevent changing MongoDB _id
        delete updatedData._id;
        delete updatedData.studentId;
        delete updatedData.createdAt;
        delete updatedData.updatedAt;

        // Sirf valid Cloudinary Aadhaar images allow karo
        applyAadhaarClean(updatedData);


        // Check admission number duplication
        if (updatedData.admissionNumber) {

            const existingStudent =
                await Student.findOne({
                    admissionNumber:
                        updatedData.admissionNumber,
                    _id: {
                        $ne: studentId
                    }
                });


            if (existingStudent) {

                return res.status(400).json({
                    success: false,
                    message:
                        "Admission number already belongs to another student."
                });

            }

        }


        const updatedStudent =
    await Student.findByIdAndUpdate(
        studentId,
        updatedData,
        {
            returnDocument: "after",
            runValidators: true
        }
    );


        // Jo purani Aadhaar image replace / remove hui hai use Cloudinary se delete karo
        ["father", "mother", "documents"].forEach(parent => {

            ["aadhaarImage", "aadhaarBackImage"].forEach(field => {

                const oldId = student[parent]?.[field]?.publicId;
                const newId = updatedStudent?.[parent]?.[field]?.publicId;

                if (oldId && oldId !== newId) {
                    destroyCloudinaryImage(oldId);
                }
            });
        });


        res.status(200).json({

            success: true,

            message:
                "Student details updated successfully.",

            student: updatedStudent

        });


    } catch (error) {

        console.error(
            "Update student error:",
            error
        );


        res.status(500).json({

            success: false,

            message:
                "Unable to update student."

        });

    }

});
// ==========================================
// PROMOTE / DEMOTE STUDENTS + YEAR SNAPSHOT
// ==========================================

function classSortRank(name) {
    const s = String(name || "").trim().toLowerCase();
    if (/^(play|pg|play\s*group|pre[-\s]*nursery)$/i.test(s)) return -3;
    if (/^(nursery|nur)$/i.test(s)) return -2;
    if (/^(l\.?k\.?g\.?|lower\s*kg)$/i.test(s)) return -1;
    if (/^(u\.?k\.?g\.?|upper\s*kg|k\.?g\.?)$/i.test(s)) return 0;
    const m = s.match(/(\d+)/);
    if (m) return parseInt(m[1], 10);
    return 999;
}

function sortClassNamesNaturally(names) {
    return [...new Set(names.map(n => String(n || "").trim()).filter(Boolean))].sort((a, b) => {
        const ra = classSortRank(a);
        const rb = classSortRank(b);
        if (ra !== rb) return ra - rb;
        return a.localeCompare(b);
    });
}

// Sirf usi class + pichhle promotion ke baad ka data (taaki 2nd/3rd saal me
// purane saal ki attendance / marks / fees dobara na jud jaaye)
async function buildStudentYearSnapshot(student, fromClass) {
    const lastRecord = await PromotionRecord.findOne({ studentMongoId: student._id })
        .sort({ promotedAt: -1 })
        .lean();
    const since = lastRecord ? new Date(lastRecord.promotedAt) : null;
    const classRx = fromClass
        ? new RegExp("^" + String(fromClass).trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$", "i")
        : null;

    const attFilter = { "students.studentId": student._id };
    const markFilter = { studentMongoId: student._id };
    const payFilter = { studentId: student.studentId };
    if (classRx) {
        attFilter.className = classRx;
        markFilter.className = classRx;
    }
    if (since) {
        attFilter.date = { $gte: since };
        markFilter.updatedAt = { $gte: since };
        payFilter.paymentDate = { $gte: since };
    }

    const [attDocs, markDocs, payDocs] = await Promise.all([
        Attendance.find(attFilter).lean(),
        ExamMarks.find(markFilter).sort({ createdAt: 1 }).lean(),
        Payment.find(payFilter).sort({ paymentDate: 1 }).lean()
    ]);

    let present = 0;
    let absent = 0;
    let holiday = 0;
    attDocs.forEach(doc => {
        const entry = (doc.students || []).find(s => String(s.studentId) === String(student._id));
        if (!entry) return;
        if (entry.status === "Present") present++;
        else if (entry.status === "Absent") absent++;
        else if (entry.status === "Holiday") holiday++;
    });
    const counted = present + absent;
    const attPct = counted > 0 ? Number(((present / counted) * 100).toFixed(2)) : 0;

    const marksSummary = markDocs.map(m => {
        const subjects = (m.subjects || []).map(sub => ({
            subjectName: sub.subjectName,
            maxMarks: Number(sub.maxMarks) || 0,
            obtainedMarks: Number(sub.obtainedMarks) || 0,
            status: sub.status || "PRESENT"
        }));
        const totalMax = subjects.reduce((acc, s) => acc + s.maxMarks, 0);
        const totalObtained = subjects.reduce((acc, s) => acc + s.obtainedMarks, 0);
        const pct = totalMax > 0 ? Number(((totalObtained / totalMax) * 100).toFixed(2)) : 0;
        return {
            exam: m.exam || "",
            totalObtained,
            totalMax,
            percentage: pct,
            subjects
        };
    });

    const totalPaid = payDocs.reduce((acc, p) => acc + (Number(p.amount) || 0), 0);
    const monthsSet = new Set();
    payDocs.forEach(p => {
        if (Array.isArray(p.months) && p.months.length) {
            p.months.forEach(mo => monthsSet.add(mo));
        } else if (p.month) {
            monthsSet.add(p.month);
        }
    });

    return {
        attendanceSummary: {
            totalDays: present + absent + holiday,
            present,
            absent,
            holiday,
            percentage: attPct
        },
        marksSummary,
        feeSummary: {
            totalPaid,
            paymentCount: payDocs.length,
            monthsPaid: Array.from(monthsSet)
        }
    };
}

app.post("/api/students/promote", async (req, res) => {
    try {
        const { studentIds, direction = "promote", targetClass = "", newSession = "" } = req.body;
        if (!Array.isArray(studentIds) || studentIds.length === 0) {
            return res.status(400).json({
                success: false,
                message: "Please select at least one student."
            });
        }
        if (direction !== "promote" && direction !== "demote") {
            return res.status(400).json({
                success: false,
                message: "Invalid action direction."
            });
        }

        const classDocs = await Class.find().lean();
        const students = await Student.find({ _id: { $in: studentIds } });
        const allClassNames = sortClassNamesNaturally([
            ...classDocs.map(c => c.name),
            ...students.map(s => s.academic?.class).filter(c => c && c !== "Passed Out")
        ]);

        const records = [];
        const skipped = [];

        for (const student of students) {
            const fromClass = String(student.academic?.class || "").trim();
            let toClass = String(targetClass || "").trim();

            if (!toClass) {
                if (direction === "promote") {
                    if (fromClass === "Passed Out") {
                        skipped.push({ studentId: student.studentId, name: student.studentName, reason: "Already Passed Out" });
                        continue;
                    }
                    const idx = allClassNames.findIndex(c => c.toLowerCase() === fromClass.toLowerCase());
                    if (idx === -1) {
                        skipped.push({ studentId: student.studentId, name: student.studentName, reason: `Unknown class "${fromClass}"` });
                        continue;
                    }
                    toClass = idx === allClassNames.length - 1 ? "Passed Out" : allClassNames[idx + 1];
                } else {
                    if (fromClass === "Passed Out") {
                        const prev = String(student.academic?.previousClass || "").trim();
                        toClass = prev || (allClassNames[allClassNames.length - 1] || "");
                    } else {
                        const idx = allClassNames.findIndex(c => c.toLowerCase() === fromClass.toLowerCase());
                        if (idx <= 0) {
                            skipped.push({ studentId: student.studentId, name: student.studentName, reason: `Already at lowest class "${fromClass}"` });
                            continue;
                        }
                        toClass = allClassNames[idx - 1];
                    }
                }
            }

            if (!toClass || toClass === fromClass) {
                skipped.push({ studentId: student.studentId, name: student.studentName, reason: "No class change" });
                continue;
            }

            const snapshot = await buildStudentYearSnapshot(student, fromClass);

            const prevSession = student.academic?.session || "";
            student.academic = student.academic || {};
            student.academic.previousClass = fromClass;
            student.academic.class = toClass;
            if (newSession && String(newSession).trim()) {
                student.academic.session = String(newSession).trim();
            }
            await student.save();

            const record = await PromotionRecord.create({
                studentMongoId: student._id,
                studentId: student.studentId || "",
                studentName: student.studentName || "",
                admissionNumber: student.admissionNumber || "",
                rollNumber: student.rollNumber || "",
                fatherName: student.father?.name || "",
                motherName: student.mother?.name || "",
                phone: student.contact?.phone || student.father?.phone || "",
                fromClass,
                toClass,
                action: direction,
                session: prevSession,
                ...snapshot,
                promotedAt: new Date()
            });

            records.push(record);
        }

        res.json({
            success: true,
            action: direction,
            updatedCount: records.length,
            skippedCount: skipped.length,
            records,
            skipped,
            message: `${records.length} student(s) ${direction === "promote" ? "promoted" : "demoted"} successfully.`
        });
    } catch (error) {
        console.error("PROMOTE STUDENTS ERROR:", error);
        res.status(500).json({
            success: false,
            message: "Failed to update student promotion."
        });
    }
});

app.get("/api/students/promotions", async (req, res) => {
    try {
        const { fromClass, toClass, action, session, search } = req.query;
        const filter = {};
        if (fromClass) filter.fromClass = fromClass;
        if (toClass) filter.toClass = toClass;
        if (action) filter.action = action;
        if (session) filter.session = session;
        if (search && String(search).trim()) {
            const rx = new RegExp(String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
            filter.$or = [
                { studentName: rx },
                { studentId: rx },
                { admissionNumber: rx },
                { rollNumber: rx },
                { fatherName: rx }
            ];
        }

        const records = await PromotionRecord.find(filter).sort({ promotedAt: -1 }).lean();
        res.json({
            success: true,
            count: records.length,
            records
        });
    } catch (error) {
        console.error("GET PROMOTIONS ERROR:", error);
        res.status(500).json({
            success: false,
            message: "Failed to fetch promotion records."
        });
    }
});

// ==========================================
// GET STUDENTS BY CLASS
// ==========================================

app.get("/api/students/class/:className", async (req, res) => {
    try {
        const className = decodeURIComponent(req.params.className).trim();

        if (!className) {
            return res.status(400).json({
                success: false,
                message: "Class name is required."
            });
        }

        const students = await Student.find({
            "academic.class": className
        }).sort({
            studentName: 1
        });

        console.log(
            `CLASS: "${className}" | STUDENTS: ${students.length}`
        );

        res.json({
            success: true,
            className,
            count: students.length,
            students
        });

    } catch (error) {
        console.error("GET CLASS STUDENTS ERROR:", error);

        res.status(500).json({
            success: false,
            message: "Unable to fetch class students."
        });
    }
});
// ==========================================
// GET SINGLE STUDENT
// ==========================================

app.get("/api/students/:id", async (req, res) => {

    try {

        const student = await Student.findById(
            req.params.id
        );


        if (!student) {

            return res.status(404).json({

                success: false,

                message: "Student not found."

            });

        }


        res.status(200).json({

            success: true,

            student: student

        });

    } catch (error) {

        console.error("Fetch student error:", error);

        res.status(500).json({

            success: false,

            message: "Unable to fetch student."

        });

    }

});


// ===============================
// TEACHER LOGIN
// ===============================

app.post("/api/teachers/login", async (req, res) => {

    try {

        const { password } = req.body || {};

        // String hi hona chahiye - object ({"$ne": ""}) se login bypass rokta hai
        if (typeof password !== "string" || !password) {

            return res.status(400).json({
                message: "Password is required."
            });

        }


        // Plaintext password match — active teacher dhundo
        const loggedInTeacher = await Teacher.findOne({
            status: "active",
            password: password
        });


        if (!loggedInTeacher) {

            return res.status(401).json({
                message: "Invalid teacher password."
            });

        }


        // Password frontend ko kabhi mat bhejna
        const teacherData = {
    teacherId: loggedInTeacher.teacherId,
    employeeId: loggedInTeacher.employeeId,
    name: loggedInTeacher.name,
    fatherName: loggedInTeacher.fatherName,
    department: loggedInTeacher.department,
    motherName: loggedInTeacher.motherName,
    husbandName: loggedInTeacher.husbandName,
    email: loggedInTeacher.email,
    phone: loggedInTeacher.phone,
    role: loggedInTeacher.role,
    gender: loggedInTeacher.gender,
    qualification: loggedInTeacher.qualification,
    joiningDate: loggedInTeacher.joiningDate,
    status: loggedInTeacher.status,
    assignedClasses: loggedInTeacher.assignedClasses,
    permissions: loggedInTeacher.permissions,
    profile: loggedInTeacher.profile
};


        res.status(200).json({

            success: true,

            message: "Teacher login successful.",

            teacher: teacherData,

            token: createToken({
                role: "teacher",
                id: String(loggedInTeacher._id)
            })

        });


    } catch (error) {

        console.error("Teacher login error:", error);

        res.status(500).json({
            message: "Server error."
        });

    }

});

// ==========================================
// SAVE / UPDATE EXAM MARKS
// MAIN STUDENT COLLECTION
// ==========================================

app.post("/api/exam-marks", async (req, res) => {

    try {

        const {
            exam,
            className,
            studentMongoId,
            marks
        } = req.body;


        // ==========================================
        // VALIDATION
        // ==========================================

        if (
            !exam ||
            !className ||
            !studentMongoId
        ) {

            return res.status(400).json({
                success: false,
                message:
                    "Exam, class and student are required."
            });

        }


        // ==========================================
        // FIND STUDENT FROM MAIN STUDENT COLLECTION
        // ==========================================

        const student =
            await Student.findById(studentMongoId);


        if (!student) {

            return res.status(404).json({
                success: false,
                message:
                    "Student not found."
            });

        }


        // ==========================================
        // VERIFY STUDENT BELONGS TO SELECTED CLASS
        // ==========================================

        if (
            String(student.academic?.class || "")
                .trim() !== String(className).trim()
        ) {

            return res.status(400).json({
                success: false,
                message:
                    "Student does not belong to this class."
            });

        }


        // ==========================================
        // MARKS ARRAY
        // ==========================================

        const marksArray =
            Array.isArray(marks)
                ? marks
                : [];


        // ==========================================
        // CALCULATE TOTALS
        // ==========================================

        let totalMaxMarks = 0;
        let totalObtainedMarks = 0;


        const formattedMarks =
    marksArray.map(item => {

        const maxMarks =
            Math.max(
                Number(item.maxMarks) || 0,
                0
            );

        const status =
            String(item.status || "PRESENT")
                .toUpperCase() === "ABSENT"
                ? "ABSENT"
                : "PRESENT";

        const obtainedMarks =
            status === "ABSENT"
                ? 0
                : Math.max(
                    Number(item.obtainedMarks) || 0,
                    0
                );


        totalMaxMarks += maxMarks;

        // ABSENT student ke 0 marks total me add honge,
        // lekin obtained marks 0 hi rahenge.
        totalObtainedMarks += Math.min(
            obtainedMarks,
            maxMarks
        );


        return {

            subjectName:
                item.subjectName || "",

            maxMarks,

            obtainedMarks:
                Math.min(
                    obtainedMarks,
                    maxMarks
                ),

            status

        };

    });


        // ==========================================
        // PERCENTAGE
        // ==========================================

        const percentage =
            totalMaxMarks > 0
                ? Number(
                    (
                        (
                            totalObtainedMarks /
                            totalMaxMarks
                        ) * 100
                    ).toFixed(2)
                )
                : 0;


        // ==========================================
        // RESULT
        // ==========================================

        const result =
            percentage >= 33
                ? "Pass"
                : "Fail";


        // ==========================================
        // FIND EXISTING RECORD
        // ==========================================

        let examMarks =
            await ExamMarks.findOne({

                exam,

                className,

                studentMongoId

            });


        // ==========================================
        // UPDATE EXISTING
        // ==========================================

        const isTeacher =
            req.user && req.user.role === "teacher";

        if (examMarks) {

            // Record locked hai (teacher ya admin ne save kiya) -> teacher edit nahi kar sakta.
            // Sirf admin unlock kar sakta hai.
            if (isTeacher && examMarks.teacherEdited) {
                return res.status(403).json({
                    success: false,
                    message:
                        "Marks are locked. Ask admin to unlock them for editing."
                });
            }

            // Teacher ya admin, jo bhi save kare -> teacher ke liye lock.
            // Admin ke structural kaam (subject order / remove subject) me
            // keepLock bheja jaata hai -> lock jaisa hai waisa rehta hai.
            const keepLock = !isTeacher && req.body.keepLock === true;
            if (!keepLock) {
                examMarks.teacherEdited = true;
            }

            examMarks.marks =
                formattedMarks;

            examMarks.totalMaxMarks =
                totalMaxMarks;

            examMarks.totalObtainedMarks =
                totalObtainedMarks;

            examMarks.percentage =
                percentage;

            examMarks.result =
                result;


            // Student latest information
            examMarks.studentId =
                student.studentId || "";

            examMarks.studentName =
                student.studentName || "";

            examMarks.fatherName =
                student.fatherName || "";

            examMarks.motherName =
                student.motherName || "";

            examMarks.rollNumber =
                student.rollNumber || "";

            examMarks.admissionNumber =
                student.admissionNumber || "";

            examMarks.phone =
                student.phone || "";

            examMarks.penNumber =
                student.penNumber || "";

            examMarks.dob =
                student.dob || "";

            examMarks.address =
                student.address || "";

            examMarks.gender =
                student.gender || "";


            await examMarks.save();


            return res.status(200).json({

                success: true,

                message:
                    "Exam marks updated successfully.",

                examMarks

            });

        }


        // ==========================================
        // CREATE NEW RECORD
        // ==========================================

        examMarks =
            await ExamMarks.create({

                exam,

                className,

                studentMongoId:
                    student._id,

                studentId:
                    student.studentId || "",

                studentName:
                    student.studentName || "",

                fatherName:
                    student.fatherName || "",

                motherName:
                    student.motherName || "",

                rollNumber:
                    student.rollNumber || "",

                admissionNumber:
                    student.admissionNumber || "",

                phone:
                    student.phone || "",

                penNumber:
                    student.penNumber || "",

                dob:
                    student.dob || "",

                address:
                    student.address || "",

                gender:
                    student.gender || "",

                marks:
                    formattedMarks,

                totalMaxMarks,

                totalObtainedMarks,

                percentage,

                result,

                // Teacher ya admin ke save ke baad teacher ke liye locked
                teacherEdited:
                    true

            });


        // ==========================================
        // RESPONSE
        // ==========================================

        res.status(201).json({

            success: true,

            message:
                "Exam marks saved successfully.",

            examMarks

        });


    } catch (error) {

        console.error(
            "Save exam marks error:",
            error
        );


        res.status(500).json({

            success: false,

            message:
                "Unable to save exam marks.",

            error:
                error.message

        });

    }

});

// ==========================================
// GET ALL UNIQUE CLASSES FROM STUDENTS
// ==========================================

app.get("/api/exam/classes", async (req, res) => {

    try {

        const classes =
            await Student.distinct(
                "academic.class"
            );


        const formattedClasses =
            classes
                .filter(
                    className =>
                        className &&
                        String(className).trim()
                )
                .map(
                    className =>
                        String(className).trim()
                )
                .sort(
                    (a, b) =>
                        a.localeCompare(
                            b,
                            undefined,
                            {
                                numeric: true
                            }
                        )
                );


        res.status(200).json({

            success: true,

            classes:
                formattedClasses

        });


    } catch (error) {

        console.error(
            "Fetch exam classes error:",
            error
        );


        res.status(500).json({

            success: false,

            message:
                "Unable to fetch classes."

        });

    }

});

// ==========================================
// GET STUDENTS FOR EXAM BY CLASS
// ==========================================

app.get(
    "/api/exam/classes/:className/students",
    async (req, res) => {

        try {

            const className =
                decodeURIComponent(
                    req.params.className
                );


            const students =
                await Student.find({

                    "academic.class":
                        className

                })
                .sort({

                    "academic.section": 1,

                    rollNumber: 1,

                    studentName: 1

                })
                .lean();


            res.status(200).json({

                success: true,

                class:
                    className,

                count:
                    students.length,

                students

            });


        } catch (error) {

            console.error(
                "Fetch exam class students error:",
                error
            );


            res.status(500).json({

                success: false,

                message:
                    "Unable to fetch class students."

            });

        }

    }
);

// ==========================================
// GET EXAM MARKS
// ==========================================

app.get(
    "/api/exam-marks/:exam/:className",
    async (req, res) => {

        try {

            const exam =
                decodeURIComponent(
                    req.params.exam
                );

            const className =
                decodeURIComponent(
                    req.params.className
                );


            const examMarks =
                await ExamMarks.find({

                    exam,

                    className

                })
                .sort({

                    rollNumber: 1,

                    studentName: 1

                })
                .lean();


            res.status(200).json({

                success: true,

                exam,

                className,

                count:
                    examMarks.length,

                examMarks

            });


        } catch (error) {

            console.error(
                "Fetch exam marks error:",
                error
            );


            res.status(500).json({

                success: false,

                message:
                    "Unable to fetch exam marks."

            });

        }

    }
);


// ==========================================
// GET ALL EXAM MARKS (every class, every exam)
// Used by result.html to build the class/student
// browser without knowing exam names in advance.
// ==========================================

app.get(
    "/api/exam-marks",
    async (req, res) => {

        try {

            const examMarks =
                await ExamMarks.find({})
                    .sort({
                        className: 1,
                        rollNumber: 1,
                        studentName: 1
                    })
                    .lean();

            res.status(200).json({

                success: true,

                count:
                    examMarks.length,

                examMarks

            });

        } catch (error) {

            console.error(
                "Fetch all exam marks error:",
                error
            );

            res.status(500).json({

                success: false,

                message:
                    "Unable to fetch exam marks."

            });

        }

    }
);
// ==========================================
// UNLOCK EXAM MARKS (ADMIN ONLY)
// Teacher routes me ye path nahi hai, isliye auth middleware
// teacher/student ko yahan aane hi nahi deta.
// Unlock ke baad teacher ek baar edit kar sakta hai, fir dobara lock.
// ==========================================

// Saare students (ek exam + class) ke marks unlock
app.post("/api/exam-marks/unlock-all", async (req, res) => {
    try {
        if (!req.user || req.user.role !== "admin") {
            return res.status(403).json({ success: false, message: "Only admin can unlock marks." });
        }

        const exam = String((req.body && req.body.exam) || "").trim();
        const className = String((req.body && req.body.className) || "").trim();

        if (!exam || !className) {
            return res.status(400).json({ success: false, message: "Exam and class are required." });
        }

        const result = await ExamMarks.updateMany(
            { exam, className, teacherEdited: true },
            { $set: { teacherEdited: false } }
        );

        res.json({
            success: true,
            message: `Unlocked marks for ${result.modifiedCount || 0} student(s).`,
            unlockedCount: result.modifiedCount || 0
        });
    } catch (error) {
        console.error("Unlock all exam marks error:", error);
        res.status(500).json({ success: false, message: "Unable to unlock marks." });
    }
});

// Ek student ke marks unlock / lock (by record id)
async function setExamMarksLock(req, res, lock) {
    try {
        if (!req.user || req.user.role !== "admin") {
            return res.status(403).json({ success: false, message: "Only admin can change lock." });
        }

        const examMarks = await ExamMarks.findById(req.params.id);

        if (!examMarks) {
            return res.status(404).json({ success: false, message: "Exam marks not found." });
        }

        examMarks.teacherEdited = lock;
        await examMarks.save();

        res.json({
            success: true,
            message: examMarks.teacherEdited ? "Marks locked." : "Marks unlocked for teacher.",
            examMarks
        });
    } catch (error) {
        console.error("Unlock exam marks error:", error);
        res.status(500).json({ success: false, message: "Unable to change lock." });
    }
}

app.post("/api/exam-marks/:id/unlock", (req, res) => setExamMarksLock(req, res, false));
app.post("/api/exam-marks/:id/lock", (req, res) => setExamMarksLock(req, res, true));

// ==========================================
// EXAM TEACHER DUTY PLAN
// ==========================================

app.get("/api/exam-teacher-plan", async (req, res) => {
    try {
        const exam = String(req.query.exam || "").trim();
        if (exam) {
            const plan = await ExamTeacherPlan.findOne({ exam }).lean();
            return res.json({
                success: true,
                data: plan || { exam, duties: [] }
            });
        }
        const plans = await ExamTeacherPlan.find().sort({ updatedAt: -1 }).lean();
        res.json({ success: true, plans });
    } catch (error) {
        console.error("Get exam teacher plan error:", error);
        res.status(500).json({
            success: false,
            message: "Failed to load teacher duty plan."
        });
    }
});

app.post("/api/exam-teacher-plan", async (req, res) => {
    try {
        const exam = String(req.body.exam || "").trim();
        const duties = req.body.duties;

        if (!exam || !Array.isArray(duties)) {
            return res.status(400).json({
                success: false,
                message: "Exam and duties list are required."
            });
        }

        const timeRegex = /^([01]\d|2[0-3]):[0-5]\d$/;
        const cleanDuties = [];

        for (let i = 0; i < duties.length; i++) {
            const d = duties[i] || {};
            const rowNum = i + 1;
            const teacherName = String(d.teacherName || "").trim();
            const subject = String(d.subject || "").trim();
            const className = String(d.className || "").trim();
            const roomNo = String(d.roomNo || "").trim();
            const date = String(d.date || "").trim();
            const day = String(d.day || "").trim();
            const startTime = String(d.startTime || "").trim();
            const endTime = String(d.endTime || "").trim();

            if (!teacherName || !subject || !roomNo || !date || !day) {
                return res.status(400).json({
                    success: false,
                    message: `Teacher, subject, room no, date and day are required (Row ${rowNum}).`
                });
            }

            if ((startTime && !endTime) || (!startTime && endTime)) {
                return res.status(400).json({
                    success: false,
                    message: `Fill both start and end time, or leave both empty (Row ${rowNum}).`
                });
            }

            if (startTime && endTime) {
                if (!timeRegex.test(startTime) || !timeRegex.test(endTime)) {
                    return res.status(400).json({
                        success: false,
                        message: `Invalid time format (Row ${rowNum}).`
                    });
                }
                if (endTime <= startTime) {
                    return res.status(400).json({
                        success: false,
                        message: `End time must be after start time (Row ${rowNum}).`
                    });
                }
            }

            cleanDuties.push({
                teacherMongoId: d.teacherMongoId || undefined,
                teacherId: String(d.teacherId || "").trim(),
                teacherName,
                subject,
                className,
                roomNo,
                date,
                day,
                startTime,
                endTime
            });
        }

        const plan = await ExamTeacherPlan.findOneAndUpdate(
            { exam },
            { exam, duties: cleanDuties },
            { new: true, upsert: true, runValidators: true }
        );

        res.json({
            success: true,
            message: "Teacher duty plan saved successfully.",
            data: plan
        });
    } catch (error) {
        console.error("Save exam teacher plan error:", error);
        res.status(500).json({
            success: false,
            message: "Failed to save teacher duty plan."
        });
    }
});

// ==========================================
// UPDATE EXAM MARKS BY ID
// ==========================================

app.put("/api/exam-marks/:id", async (req, res) => {

    try {

        const examId = req.params.id;
        const {
            exam,
            className,
            studentMongoId,
            studentId,
            studentName,
            rollNumber,
            admissionNumber,
            fatherName,
            motherName,
            marks,
            division
        } = req.body;

        // ==========================================
        // VALIDATION
        // ==========================================

        if (!examId) {
            return res.status(400).json({
                success: false,
                message: "Exam ID is required."
            });
        }

        // ==========================================
        // FIND EXISTING EXAM MARKS
        // ==========================================

        const examMarks = await ExamMarks.findById(examId);

        if (!examMarks) {
            return res.status(404).json({
                success: false,
                message: "Exam marks not found."
            });
        }

        const isTeacher = req.user && req.user.role === "teacher";

        if (isTeacher && examMarks.teacherEdited) {
            return res.status(403).json({
                success: false,
                message: "Marks are locked. Ask admin to unlock them for editing."
            });
        }

        // Teacher ya admin, jo bhi save kare -> teacher ke liye lock
        examMarks.teacherEdited = true;

        // ==========================================
        // MARKS ARRAY
        // ==========================================

        const marksArray = Array.isArray(marks) ? marks : [];

        // ==========================================
        // CALCULATE TOTALS
        // ==========================================

        let totalMaxMarks = 0;
        let totalObtainedMarks = 0;

        const formattedMarks = marksArray.map(item => {

    const maxMarks =
        Math.max(
            Number(item.maxMarks) || 0,
            0
        );

    const status =
        String(item.status || "PRESENT")
            .toUpperCase() === "ABSENT"
            ? "ABSENT"
            : "PRESENT";

    const obtainedMarks =
        status === "ABSENT"
            ? 0
            : Math.max(
                Number(item.obtainedMarks) || 0,
                0
            );


    totalMaxMarks += maxMarks;

    totalObtainedMarks += Math.min(
        obtainedMarks,
        maxMarks
    );


    return {

        subjectName:
            item.subjectName || "",

        maxMarks,

        obtainedMarks:
            Math.min(
                obtainedMarks,
                maxMarks
            ),

        status

    };

});

        // ==========================================
        // PERCENTAGE
        // ==========================================

        const percentage = totalMaxMarks > 0
            ? Number(((totalObtainedMarks / totalMaxMarks) * 100).toFixed(2))
            : 0;

        // ==========================================
        // RESULT
        // ==========================================

        const result = percentage >= 33 ? "Pass" : "Fail";

        // ==========================================
        // UPDATE EXAM MARKS
        // ==========================================

        examMarks.exam = exam || examMarks.exam;
        examMarks.className = className || examMarks.className;
        examMarks.studentMongoId = studentMongoId || examMarks.studentMongoId;
        examMarks.studentId = studentId || examMarks.studentId;
        examMarks.studentName = studentName || examMarks.studentName;
        examMarks.rollNumber = rollNumber || examMarks.rollNumber;
        examMarks.admissionNumber = admissionNumber || examMarks.admissionNumber;
        examMarks.fatherName = fatherName || examMarks.fatherName;
        examMarks.motherName = motherName || examMarks.motherName;
        examMarks.marks = formattedMarks;
        examMarks.totalMaxMarks = totalMaxMarks;
        examMarks.totalObtainedMarks = totalObtainedMarks;
        examMarks.percentage = percentage;
        examMarks.result = result;
        examMarks.division = division !== undefined ? division : examMarks.division;   // 👈 ye line add karo

        await examMarks.save();

        // ==========================================
        // RESPONSE
        // ==========================================

        res.status(200).json({
            success: true,
            message: "Exam marks updated successfully.",
            examMarks
        });

    } catch (error) {

        console.error("Update exam marks error:", error);

        res.status(500).json({
            success: false,
            message: "Unable to update exam marks.",
            error: error.message
        });

    }

});


// Add Teacher
// Add Teacher
app.post("/api/teachers", async (req, res) => {

    try {

        const {
            name,
            fatherName,
            department,
            motherName,
            husbandName,
            employeeId,
            email,
            phone,
            password,
            gender,
            qualification,
            joiningDate,
            assignedClasses,
            profile
        } = req.body;


        // Required fields
        if (!name || !employeeId || !email || !phone || !password) {

            return res.status(400).json({
                message: "Please fill all required fields."
            });

        }


        // Check duplicate email
        const existingTeacher = await Teacher.findOne({
            email: email.toLowerCase()
        });

        if (existingTeacher) {

            return res.status(400).json({
                message: "Teacher with this email already exists."
            });

        }


        // Check duplicate employee ID
        const existingEmployee = await Teacher.findOne({
            employeeId
        });

        if (existingEmployee) {

            return res.status(400).json({
                message: "Employee ID already exists."
            });

        }


        // Generate Teacher ID
        const lastTeacher = await Teacher
            .findOne()
            .sort({ createdAt: -1 });


        let teacherNumber = 1;

        if (lastTeacher && lastTeacher.teacherId) {

            const number = parseInt(
                lastTeacher.teacherId.replace("TCH", "")
            );

            if (!isNaN(number)) {
                teacherNumber = number + 1;
            }
        }


        const teacherId =
            "TCH" + String(teacherNumber).padStart(3, "0");


        // Create teacher
        const teacher = new Teacher({

            teacherId,

            employeeId,

            name,

            fatherName: fatherName || "",
            department: department || "",
            motherName: motherName || "",
            husbandName: husbandName || "",

            email: email.toLowerCase(),

            phone,

            password,

            role: "teacher",

            gender,

            qualification,

            joiningDate,

            assignedClasses,

            permissions: {
                viewStudents: true,
                markAttendance: true,
                viewAttendance: true,
                enterMarks: true,
                editMarks: true,
                viewResults: true,
                viewFees: false,
                manageFees: false,
                generateAdmitCard: false
            },

            profile

        });


        await teacher.save();


        res.status(201).json({

            success: true,

            message: "Teacher added successfully.",

            teacher: {
                teacherId: teacher.teacherId,
                employeeId: teacher.employeeId,
                name: teacher.name,
                fatherName: teacher.fatherName,
                department: teacher.department,
                motherName: teacher.motherName,
                husbandName: teacher.husbandName,
                email: teacher.email,
                role: teacher.role,
                assignedClasses: teacher.assignedClasses
            }

        });

    } catch (error) {

        console.error(error);

        res.status(500).json({
            success: false,
            message: "Server error."
        });

    }

});


// "14:30" -> "02:30 PM"
function formatTime12h(time) {
    if (!time || !/^\d{2}:\d{2}$/.test(time)) return time || "";
    let [h, m] = time.split(":").map(Number);
    const ampm = h >= 12 ? "PM" : "AM";
    h = h % 12 || 12;
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")} ${ampm}`;
}

function formatTimeRange(subject) {
    if (!subject.startTime || !subject.endTime) return "";
    return `${formatTime12h(subject.startTime)} - ${formatTime12h(subject.endTime)}`;
}

app.get("/api/admitcard/download", async (req, res) => {
    try {
        const { exam, className } = req.query;

        if (!exam || !className) {
            return res.status(400).json({
                success: false,
                message: "Exam and class are required"
            });
        }

        const admitCard = await AdmitCard.findOne({
            exam: exam,
            className: className
        });

        if (!admitCard) {
            return res.status(404).json({
                success: false,
                message: "Admit card schedule not found"
            });
        }

        const students = await Student.find({
            "academic.class": className
        }).lean();

        if (!students.length) {
            return res.status(404).json({
                success: false,
                message: "No students found in this class"
            });
        }

        let csv = "";

        csv += [
            "Student Name",
            "Student ID",
            "Admission Number",
            "Roll Number",
            "Father Name",
            "Mother Name",
            "DOB",
            "Gender",
            "Class",
            "Section",
            "Exam",
            "Subject",
            "Exam Date",
            "Exam Day",
            "Exam Time",
            "Room No"
        ].join(",") + "\n";

        const roomByStudent = new Map(
            (admitCard.studentRooms || []).map(r => [String(r.studentId), r.roomNo])
        );

        students.forEach(student => {

            const studentRoom = roomByStudent.get(String(student.studentId)) || admitCard.roomNo || "";

            admitCard.subjects.forEach(subject => {

                const row = [
                    student.studentName || "",
                    student.studentId || "",
                    student.admissionNumber || "",
                    student.rollNumber || "",
                    student.father?.name || "",
                    student.mother?.name || "",
                    formatDOB(student.dob),
                    student.gender || "",
                    student.academic?.class || "",
                    student.academic?.section || "",
                    exam,
                    subject.subject || "",
                    subject.date || "",
                    subject.day || "",
                    formatTimeRange(subject),
                    studentRoom
                ];

                csv += row
                    .map(value => `"${String(value).replace(/"/g, '""')}"`)
                    .join(",") + "\n";
            });
        });

        res.setHeader(
            "Content-Type",
            "text/csv; charset=utf-8"
        );

        res.setHeader(
            "Content-Disposition",
            `attachment; filename="Admit_Cards_${exam}_${className}.csv"`
        );

        res.send("\uFEFF" + csv);

    } catch (error) {

        console.error("Admit card download error:", error);

        res.status(500).json({
            success: false,
            message: error.message
        });
    }
});

// Ek student ka room set/clear karo (exam + class ke admit card me)
app.post("/api/admitcard/room", async (req, res) => {
    try {
        const { exam, className } = req.body;
        const studentId = String(req.body.studentId || "").trim();
        const roomNo = String(req.body.roomNo || "").trim().slice(0, 20);

        if (!exam || !className || !studentId) {
            return res.status(400).json({ success: false, message: "Exam, class and student are required" });
        }

        const admitCard = await AdmitCard.findOne({ exam, className });
        if (!admitCard) {
            return res.status(404).json({ success: false, message: "Admit card not created yet" });
        }

        const list = (admitCard.studentRooms || []).filter(r => String(r.studentId) !== studentId);
        if (roomNo) list.push({ studentId, roomNo });
        admitCard.studentRooms = list;
        await admitCard.save();

        res.json({ success: true, roomNo });
    } catch (error) {
        console.error("Admit card room save error:", error);
        res.status(500).json({ success: false, message: "Failed to save room" });
    }
});

// GET saved admit card schedule (used by admit-card.html to preview/edit)
app.get("/api/admitcard", async (req, res) => {
    try {
        const { exam, className } = req.query;

        if (!exam || !className) {
            return res.status(400).json({
                success: false,
                message: "Exam and class are required"
            });
        }

        const admitCard = await AdmitCard.findOne({ exam, className }).lean();

        if (!admitCard) {
            return res.status(404).json({
                success: false,
                message: "Admit card not created yet"
            });
        }

        res.json({ success: true, data: admitCard });

    } catch (error) {
        console.error("Admit card fetch error:", error);
        res.status(500).json({
            success: false,
            message: "Failed to fetch admit card"
        });
    }
});

app.post("/api/admitcard", async (req, res) => {
    try {
        const { exam, className, subjects } = req.body;
        const roomNo = String(req.body.roomNo || "").trim().slice(0, 20);

        if (!exam || !className || !Array.isArray(subjects) || subjects.length === 0) {
            return res.status(400).json({
                success: false,
                message: "Exam, class and subjects are required"
            });
        }

        const timeRegex = /^([01]\d|2[0-3]):[0-5]\d$/;

        for (let i = 0; i < subjects.length; i++) {
            const sub = subjects[i];
            const label = sub.subject || `Row ${i + 1}`;

            if (!sub.subject || !sub.date || !sub.day) {
                return res.status(400).json({
                    success: false,
                    message: `Subject, date and day are required (${label})`
                });
            }

            // Time is OPTIONAL: either both empty, or both filled
            const hasStart = !!sub.startTime;
            const hasEnd = !!sub.endTime;

            if (hasStart !== hasEnd) {
                return res.status(400).json({
                    success: false,
                    message: `Fill both start and end time, or leave both empty (${label})`
                });
            }

            if (hasStart && hasEnd) {
                if (!timeRegex.test(sub.startTime) || !timeRegex.test(sub.endTime)) {
                    return res.status(400).json({
                        success: false,
                        message: `Invalid time format (${label})`
                    });
                }

                if (sub.endTime <= sub.startTime) {
                    return res.status(400).json({
                        success: false,
                        message: `End time must be after start time (${label})`
                    });
                }
            }
        }

        const cleanSubjects = subjects.map(sub => ({
            subject: String(sub.subject).trim(),
            date: sub.date,
            day: sub.day,
            startTime: sub.startTime || "",
            endTime: sub.endTime || ""
        }));

        const admitCard = await AdmitCard.findOneAndUpdate(
            {
                exam: exam,
                className: className
            },
            {
                exam: exam,
                className: className,
                roomNo: roomNo,
                subjects: cleanSubjects
            },
            {
                new: true,
                upsert: true,
                runValidators: true
            }
        );

        res.status(200).json({
            success: true,
            message: "Admit card saved successfully",
            data: admitCard
        });

    } catch (error) {
        console.error("Admit card save error:", error);

        res.status(500).json({
            success: false,
            message: "Failed to save admit card",
            error: error.message
        });
    }
});



// ==============================
// NOTICE BOARD
// ==============================

// GET ALL NOTICES
app.get("/api/notices", async (req, res) => {

    try {

        const notices = await Notice
            .find()
            .sort({ createdAt: -1 });

        res.json({
            success: true,
            notices
        });

    } catch (error) {

        console.error(error);

        res.status(500).json({
            success: false,
            message: "Failed to fetch notices"
        });
    }
});


// ADD NOTICE
app.post("/api/notices", async (req, res) => {

    try {

        const { notice } = req.body;

        if (!notice || !notice.trim()) {

            return res.status(400).json({
                success: false,
                message: "Notice is required"
            });
        }

        const newNotice =
            await Notice.create({
                notice: notice.trim()
            });

        res.status(201).json({
            success: true,
            notice: newNotice
        });

    } catch (error) {

        console.error(error);

        res.status(500).json({
            success: false,
            message: "Failed to add notice"
        });
    }
});


// DELETE NOTICE
app.delete("/api/notices/:id", async (req, res) => {

    try {

        const deleted =
            await Notice.findByIdAndDelete(
                req.params.id
            );

        if (!deleted) {

            return res.status(404).json({
                success: false,
                message: "Notice not found"
            });
        }

        res.json({
            success: true,
            message: "Notice deleted successfully"
        });

    } catch (error) {

        console.error(error);

        res.status(500).json({
            success: false,
            message: "Failed to delete notice"
        });
    }
});


app.post("/api/students/login", async (req, res) => {
    try {
        const { dob } = req.body || {};

        if (typeof dob !== "string" || !dob.trim()) {
            return res.status(400).json({
                success: false,
                message: "Date of birth is required."
            });
        }

        // Expected format: DD/MM/YYYY
        const parts = dob.trim().split("/");

        if (parts.length !== 3) {
            return res.status(400).json({
                success: false,
                message: "Please enter DOB in DD/MM/YYYY format."
            });
        }

        const day = Number(parts[0]);
        const month = Number(parts[1]);
        const year = Number(parts[2]);

        if (
            !day ||
            !month ||
            !year ||
            day < 1 ||
            day > 31 ||
            month < 1 ||
            month > 12 ||
            year < 1900
        ) {
            return res.status(400).json({
                success: false,
                message: "Invalid date of birth."
            });
        }

        /*
         * DOB is now saved as typed text, so match the text the student
         * entered (with a few common spellings). Old records that still
         * hold a real Date are matched with the date range below.
         */

        const pad = n => String(n).padStart(2, "0");
        const textVariants = new Set();

        [ "/", "-", "." ].forEach(sep => {
            textVariants.add(pad(day) + sep + pad(month) + sep + year);
            textVariants.add(day + sep + month + sep + year);
        });

        const startDate = new Date(year, month - 1, day, 0, 0, 0, 0);
        const endDate = new Date(year, month - 1, day + 1, 0, 0, 0, 0);

        const student = await Student.findOne({
            $or: [
                { dob: { $in: Array.from(textVariants) } },
                { dob: { $gte: startDate, $lt: endDate } }
            ]
        }).select("-__v");

        if (!student) {
            return res.status(401).json({
                success: false,
                message: "Invalid date of birth or student not found."
            });
        }

        // Send student data to frontend
        return res.json({
            success: true,
            message: "Student login successful.",
            student: student,
            token: createToken({
                role: "student",
                studentId: String(student.studentId)
            })
        });

    } catch (error) {
        console.error("Student login error:", error);

        return res.status(500).json({
            success: false,
            message: "Server error during student login."
        });
    }
});

app.get("/api/exam-marks/student/:studentMongoId", async (req, res) => {
    try {
        const examMarks = await ExamMarks.find({
            studentMongoId: req.params.studentMongoId
        }).sort({ createdAt: 1 });

        res.json({
            success: true,
            examMarks
        });

    } catch (error) {
        console.error(error);

        res.status(500).json({
            success: false,
            message: "Unable to fetch student results."
        });
    }
});


app.get("/api/student/exam-marks/:studentId", async (req, res) => {
    try {
        const { studentId } = req.params;

        const examMarks = await ExamMarks.find({
            studentId: studentId
        }).sort({
            createdAt: 1
        });

        res.json({
            success: true,
            examMarks
        });

    } catch (error) {
        console.error("Student exam marks error:", error);

        res.status(500).json({
            success: false,
            message: "Unable to fetch exam marks."
        });
    }
});


app.get("/api/student/attendance/:studentId", async (req, res) => {
    try {
        const { studentId } = req.params;

        // Student collection se student find karo
        const student = await Student.findOne({
            studentId: studentId
        }).lean();

        if (!student) {
            return res.status(404).json({
                success: false,
                message: "Student not found."
            });
        }

        // Attendance collection me MongoDB _id se search karo
        const attendance = await Attendance.find({
            "students.studentId": student._id
        })
        .sort({ date: -1 })
        .lean();

        // Sirf logged-in student ka attendance record nikalo
        const studentAttendance = attendance.map(record => {

            const studentRecord =
                record.students.find(
                    item =>
                        String(item.studentId) ===
                        String(student._id)
                );

            return {
                _id: record._id,
                date: record.date,
                className: record.className,
                session: record.session,
                studentId: studentRecord?.studentId || student._id,
                studentName: studentRecord?.studentName || student.studentName,
                rollNumber: studentRecord?.rollNumber || student.rollNumber,
                status: studentRecord?.status || "Absent",
                isHoliday: !!record.isHoliday,
                holidayReason: record.holidayReason || "",
                holidayName: record.holidayName || ""
            };

        });

        res.json({
            success: true,
            attendance: studentAttendance
        });

    } catch (error) {

        console.error(
            "Student attendance error:",
            error
        );

        res.status(500).json({
            success: false,
            message: "Unable to load student attendance."
        });

    }
});


// ===============================
// TIME TABLE APIs
// ===============================

/* =========================================================
   GET ALL TIMETABLES
========================================================= */
/* =========================================================
   GET ALL TIMETABLES
========================================================= */

app.get("/api/timetable", async (req, res) => {
    try {

        const timetables = await TimeTable
            .find()
            .sort({ season: 1 });

        res.json({
            success: true,
            timetables
        });

    } catch (error) {

        console.error("Fetch timetable error:", error);

        res.status(500).json({
            success: false,
            message: "Unable to fetch timetable."
        });
    }
});


/* =========================================================
   GET TIMETABLE BY SEASON
========================================================= */

app.get("/api/timetable/:season", async (req, res) => {
    try {

        const timetable = await TimeTable.findOne({
            season: req.params.season
        });

        if (!timetable) {
            return res.status(404).json({
                success: false,
                message: `${req.params.season} timetable not found.`
            });
        }

        res.json({
            success: true,
            timetable
        });

    } catch (error) {

        console.error("Fetch timetable error:", error);

        res.status(500).json({
            success: false,
            message: "Unable to fetch timetable."
        });
    }
});


/* =========================================================
   NORMALIZE LECTURES
========================================================= */

function normalizeLectures(lectures) {

    if (!Array.isArray(lectures)) {
        return [];
    }

    return lectures.map((lecture, index) => {

        const formatted = {

            type:
                lecture.type === "lunch"
                    ? "lunch"
                    : "lecture",

            lectureNumber:
                lecture.type === "lunch"
                    ? undefined
                    : (
                        Number(lecture.lectureNumber) ||
                        index + 1
                    ),

            from: lecture.from || "",

            to: lecture.to || "",

            classes: {}
        };


        /* =========================================
           LUNCH
        ========================================= */

        if (lecture.type === "lunch") {
            formatted.classes = {};
            return formatted;
        }


        /* =========================================
           CLASSES
        ========================================= */

        if (
            lecture.classes &&
            typeof lecture.classes === "object"
        ) {

            for (
                const [className, classData]
                of Object.entries(lecture.classes)
            ) {

                if (!className) continue;


                /* =====================================
                   NEW FORMAT

                   Class 1: {
                       teacherId,
                       teacherName,
                       subject
                   }
                ===================================== */

                if (
                    classData &&
                    typeof classData === "object" &&
                    !Array.isArray(classData)
                ) {

                    formatted.classes[className] = {

                        teacherId:
                            classData.teacherId || "",

                        teacherName:
                            classData.teacherName || "",

                        subject:
                            classData.subject || ""
                    };

                }


                /* =====================================
                   OLD FORMAT

                   Class 1: "Rahul Sir"

                   Convert old data automatically
                ===================================== */

                else {

                    formatted.classes[className] = {

                        teacherId: "",

                        teacherName:
                            classData || "",

                        subject: ""
                    };
                }
            }
        }

        return formatted;
    });
}


/* =========================================================
   CREATE / SAVE TIMETABLE
========================================================= */

app.post("/api/timetable", async (req, res) => {

    try {

        const {
            season,
            teacherTiming,
            studentTiming,
            prayerBell,
            lectures
        } = req.body;


        /* =========================================
           VALIDATION
        ========================================= */

        if (!season) {

            return res.status(400).json({
                success: false,
                message: "Season is required."
            });
        }


        if (
            lectures !== undefined &&
            !Array.isArray(lectures)
        ) {

            return res.status(400).json({
                success: false,
                message: "Lectures must be an array."
            });
        }


        /* =========================================
           FORMAT LECTURES
        ========================================= */

        const formattedLectures =
            normalizeLectures(lectures);


        /* =========================================
           SAVE / UPSERT
        ========================================= */

        const timetable =
            await TimeTable.findOneAndUpdate(

                {
                    season
                },

                {
                    season,

                    teacherTiming:
                        teacherTiming || "",

                    studentTiming:
                        studentTiming || "",

                    prayerBell:
                        prayerBell || "",

                    lectures:
                        formattedLectures
                },

                {
                    new: true,

                    upsert: true,

                    runValidators: true,

                    setDefaultsOnInsert: true
                }
            );


        res.json({

            success: true,

            message:
                `${season} timetable saved successfully.`,

            timetable
        });


    } catch (error) {

        console.error(
            "Save timetable error:",
            error
        );

        res.status(500).json({

            success: false,

            message:
                "Unable to save timetable.",

            error:
                error.message
        });
    }
});


/* =========================================================
   UPDATE TIMETABLE BY ID
========================================================= */

app.put("/api/timetable/:id", async (req, res) => {

    try {

        const {
            season,
            teacherTiming,
            studentTiming,
            prayerBell,
            lectures
        } = req.body;


        /* =========================================
           VALIDATION
        ========================================= */

        if (!season) {

            return res.status(400).json({

                success: false,

                message:
                    "Season is required."
            });
        }


        if (
            lectures !== undefined &&
            !Array.isArray(lectures)
        ) {

            return res.status(400).json({

                success: false,

                message:
                    "Lectures must be an array."
            });
        }


        /* =========================================
           FORMAT LECTURES
        ========================================= */

        const formattedLectures =
            normalizeLectures(lectures);


        /* =========================================
           UPDATE
        ========================================= */

        const timetable =
            await TimeTable.findByIdAndUpdate(

                req.params.id,

                {

                    season,

                    teacherTiming:
                        teacherTiming || "",

                    studentTiming:
                        studentTiming || "",

                    prayerBell:
                        prayerBell || "",

                    lectures:
                        formattedLectures
                },

                {
                    new: true,

                    runValidators: true
                }
            );


        if (!timetable) {

            return res.status(404).json({

                success: false,

                message:
                    "Timetable not found."
            });
        }


        res.json({

            success: true,

            message:
                "Timetable updated successfully.",

            timetable
        });


    } catch (error) {

        console.error(
            "Update timetable error:",
            error
        );

        res.status(500).json({

            success: false,

            message:
                "Unable to update timetable.",

            error:
                error.message
        });
    }
});


/* =========================================================
   DELETE TIMETABLE
========================================================= */

app.delete("/api/timetable/:id", async (req, res) => {

    try {

        const timetable =
            await TimeTable.findByIdAndDelete(
                req.params.id
            );


        if (!timetable) {

            return res.status(404).json({

                success: false,

                message:
                    "Timetable not found."
            });
        }


        res.json({

            success: true,

            message:
                "Timetable deleted successfully."
        });


    } catch (error) {

        console.error(
            "Delete timetable error:",
            error
        );

        res.status(500).json({

            success: false,

            message:
                "Unable to delete timetable."
        });
    }
});

// DELETE student by id
// DELETE student by id (Mongo _id)
app.delete("/api/students/:id", async (req, res) => {
    try {
        const { id } = req.params;

        const deletedStudent = await Student.findByIdAndDelete(id);

        if (!deletedStudent) {
            return res.status(404).json({
                success: false,
                message: "Student not found."
            });
        }

        // Student ke saath uske parents ki Aadhaar images bhi Cloudinary se hatao
        destroyCloudinaryImage(deletedStudent.father?.aadhaarImage?.publicId);
        destroyCloudinaryImage(deletedStudent.mother?.aadhaarImage?.publicId);
        destroyCloudinaryImage(deletedStudent.documents?.aadhaarImage?.publicId);
        destroyCloudinaryImage(deletedStudent.father?.aadhaarBackImage?.publicId);
        destroyCloudinaryImage(deletedStudent.mother?.aadhaarBackImage?.publicId);
        destroyCloudinaryImage(deletedStudent.documents?.aadhaarBackImage?.publicId);

        res.status(200).json({
            success: true,
            message: "Student deleted successfully.",
            student: deletedStudent
        });
    } catch (error) {
        console.error("Delete student error:", error);
        res.status(500).json({
            success: false,
            message: "Unable to delete student."
        });
    }
});

// ==========================================
// DELETE TEACHER
// ==========================================

app.delete("/api/teachers/:id", async (req, res) => {

    try {

        const teacher = await Teacher.findByIdAndDelete(
            req.params.id
        );


        if (!teacher) {

            return res.status(404).json({

                success: false,

                message: "Teacher not found."

            });

        }


        res.status(200).json({

            success: true,

            message: "Teacher deleted successfully."

        });


    } catch (error) {

        console.error(
            "Delete teacher error:",
            error
        );


        res.status(500).json({

            success: false,

            message: "Unable to delete teacher."

        });

    }

});


// DELETE /api/payments/:paymentId
app.delete('/api/payments/:paymentId', async (req, res) => {
    try {
        const { paymentId } = req.params;

        const deletedPayment = await Payment.findByIdAndDelete(paymentId);

        if (!deletedPayment) {
            return res.status(404).json({ success: false, message: 'Payment record not found.' });
        }

        return res.status(200).json({ success: true, message: 'Payment deleted successfully.' });
    } catch (error) {
        console.error('Error deleting payment:', error);
        return res.status(500).json({ success: false, message: 'Server error while deleting payment.' });
    }
});



function escapeRegex(string) {

  return string.replace(
    /[.*+?^${}()|[\]\\]/g,
    "\\$&"
  );

}

app.get("/api/classes", async (req, res) => {
    try {
        const classes = await Class.find().sort({ name: 1 });

        res.json({
            success: true,
            classes
        });

    } catch (error) {
        console.error("GET CLASSES ERROR:", error);

        res.status(500).json({
            success: false,
            message: "Failed to fetch classes"
        });
    }
});
app.post("/api/classes", async (req, res) => {
    try {
        const { name } = req.body;

        if (!name || !name.trim()) {
            return res.status(400).json({
                success: false,
                message: "Class name is required"
            });
        }

        const className = name.trim();

        const existingClass = await Class.findOne({
            name: className
        });

        if (existingClass) {
            return res.status(409).json({
                success: false,
                message: `${className} already exists`
            });
        }

        const newClass = await Class.create({
            name: className
        });

        res.status(201).json({
            success: true,
            message: "Class created successfully",
            class: newClass
        });

    } catch (error) {
        console.error("CREATE CLASS ERROR:", error);

        res.status(500).json({
            success: false,
            message: "Failed to create class"
        });
    }
});


// ================= CLASS-WISE STUDENT COUNTS =================

app.get("/api/class-student-counts", async (req, res) => {
  try {
    const counts = await Student.aggregate([
      {
        $match: {
          status: "active"
        }
      },
      {
        $group: {
          _id: "$academic.class",
          studentCount: { $sum: 1 }
        }
      }
    ]);

    const result = {};

    counts.forEach(item => {
      if (item._id !== null && item._id !== undefined) {
        result[String(item._id).trim()] = item.studentCount;
      }
    });

    res.json({
      success: true,
      counts: result
    });

  } catch (error) {
    console.error("Class student count error:", error);

    res.status(500).json({
      success: false,
      message: "Unable to get class student counts"
    });
  }
});



/* =============================================================
   TEACHER ATTENDANCE — ADD THESE TO server.js
   =============================================================

   STEP 1: Top of server.js, saath me baaki model requires ke,
   ye line add kar:

       const TeacherAttendance = require("./models/TeacherAttendance");

   STEP 2: Neeche ke saare routes kahin bhi (student/attendance
   routes ke paas) paste kar de, jaise "app.listen" se upar.
============================================================= */


// ==========================================
// HELPER: "YYYY-MM-DD" -> UTC midnight Date
// ==========================================
function toAttendanceDate(dateStr) {
    if (/^\d{4}-\d{2}-\d{2}/.test(String(dateStr))) {
        return new Date(String(dateStr).slice(0, 10) + "T00:00:00.000Z");
    }
    const d = new Date(dateStr);
    d.setUTCHours(0, 0, 0, 0);
    return d;
}

// ==========================================
// SAVE / UPDATE TEACHER ATTENDANCE (for a date)
// ==========================================

app.post("/api/teacher-attendance", async (req, res) => {

    try {

        const { date, teachers } = req.body;

        if (!date || !teachers || !Array.isArray(teachers)) {

            return res.status(400).json({
                success: false,
                message: "Date and teacher attendance list are required."
            });

        }

        // Date ko UTC midnight par normalize karo (server timezone se koi farak nahi padega)
        const attendanceDate = toAttendanceDate(date);

        const existing = await TeacherAttendance.findOne({
            date: attendanceDate
        });

        // Purani entries ka map (taaki khaali time se purana time overwrite na ho)
        const oldMap = {};
        if (existing) {
            existing.teachers.forEach((e) => {
                oldMap[String(e.teacher)] = e;
            });
        }

        const cleanedTeachers = teachers.map((t) => {

            const status = t.status || "Present";
            let inTime = t.inTime || "";
            let outTime = t.outTime || "";

            const old = oldMap[String(t.teacher)];

            // Page se time khaali aaya par DB me pehle se saved hai
            // (aur teacher Absent nahi hai) to purana time safe rakho
            if (old && status !== "Absent") {
                if (!inTime) inTime = old.inTime || "";
                if (!outTime) outTime = old.outTime || "";
            }

            return {
                teacher: t.teacher,
                teacherId: t.teacherId || "",
                employeeId: t.employeeId || "",
                name: t.name || "",
                department: t.department || "",
                status,
                inTime,
                outTime
            };
        });

        if (existing) {

            // Payload me jo teachers nahi aaye (jaise baad me inactive ho gaye),
            // unki purani entries (status + in/out time) delete na ho
            const sentIds = new Set(cleanedTeachers.map((t) => String(t.teacher)));
            existing.teachers.forEach((e) => {
                if (!sentIds.has(String(e.teacher))) {
                    cleanedTeachers.push(e.toObject());
                }
            });

            existing.teachers = cleanedTeachers;
            await existing.save();

            return res.status(200).json({
                success: true,
                message: "Teacher attendance updated successfully.",
                attendance: existing
            });

        }

        const attendance = await TeacherAttendance.create({
            date: attendanceDate,
            teachers: cleanedTeachers
        });

        res.status(201).json({
            success: true,
            message: "Teacher attendance saved successfully.",
            attendance
        });

    } catch (error) {

        console.error("Save teacher attendance error:", error);

        res.status(500).json({
            success: false,
            message: "Unable to save teacher attendance."
        });

    }

});


// ==========================================
// GET TEACHER ATTENDANCE BY DATE
// ==========================================

app.get("/api/teacher-attendance/:date", async (req, res) => {

    try {

        const { date } = req.params;

        const attendanceDate = toAttendanceDate(date);

        res.set("Cache-Control", "no-store");

        const attendance = await TeacherAttendance.findOne({
            date: attendanceDate
        });

        if (!attendance) {

            return res.status(404).json({
                success: false,
                message: "Attendance not found for this date."
            });

        }

        res.status(200).json({
            success: true,
            attendance
        });

    } catch (error) {

        console.error("Fetch teacher attendance error:", error);

        res.status(500).json({
            success: false,
            message: "Unable to fetch teacher attendance."
        });

    }

});


// ==========================================
// MONTHLY REPORT OF ONE TEACHER (used for PDF)
// GET /api/teacher-attendance-report/:teacherId/:month   (month = YYYY-MM)
// ==========================================

app.get("/api/teacher-attendance-report/:teacherId/:month", async (req, res) => {

    try {

        const { teacherId, month } = req.params;

        if (!/^\d{4}-\d{2}$/.test(month)) {
            return res.status(400).json({
                success: false,
                message: "Month must be in YYYY-MM format."
            });
        }

        const [y, m] = month.split("-").map(Number);
        const start = new Date(Date.UTC(y, m - 1, 1));
        const end = new Date(Date.UTC(y, m, 1));

        res.set("Cache-Control", "no-store");

        const records = await TeacherAttendance
            .find({ date: { $gte: start, $lt: end } })
            .sort({ date: 1 });

        const days = [];

        records.forEach((record) => {
            const entry = record.teachers.find(
                (e) => String(e.teacher) === String(teacherId)
            );
            if (!entry) return;

            days.push({
                date: record.date.toISOString().slice(0, 10),
                status: entry.status,
                inTime: entry.inTime || "",
                outTime: entry.outTime || ""
            });
        });

        res.status(200).json({ success: true, month, days });

    } catch (error) {

        console.error("Teacher monthly report error:", error);

        res.status(500).json({
            success: false,
            message: "Unable to build monthly report."
        });

    }

});


// ==========================================
// (OPTIONAL) GET ALL TEACHER ATTENDANCE RECORDS
// Useful for a history / report page later
// ==========================================

app.get("/api/teacher-attendance", async (req, res) => {

    try {

        res.set("Cache-Control", "no-store");

        const records = await TeacherAttendance
            .find()
            .sort({ date: -1 });

        res.status(200).json({
            success: true,
            count: records.length,
            records
        });

    } catch (error) {

        console.error("Fetch all teacher attendance error:", error);

        res.status(500).json({
            success: false,
            message: "Unable to fetch teacher attendance records."
        });

    }

});


// EDIT CLASS NAME
app.put("/api/classes/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const { name } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).json({
        success: false,
        message: "Class name is required"
      });
    }

    const newName = name.trim();

    // Find class
    const classData = await Class.findById(id);

    if (!classData) {
      return res.status(404).json({
        success: false,
        message: "Class not found"
      });
    }

    const oldName = classData.name;

    // Check duplicate class name
    const existingClass = await Class.findOne({
      name: newName,
      _id: { $ne: id }
    });

    if (existingClass) {
      return res.status(409).json({
        success: false,
        message: "A class with this name already exists"
      });
    }

    // Update class name
    classData.name = newName;

    await classData.save();

    /*
     * IMPORTANT:
     * If students store class name as a string,
     * update those students too.
     *
     * Remove this section if your students reference
     * the class using class ID instead.
     */

    await Student.updateMany(
      { "academic.class": oldName },
      {
        $set: {
          "academic.class": newName
        }
      }
    );

    res.json({
      success: true,
      message: "Class updated successfully",
      oldName,
      newName,
      class: classData
    });

  } catch (error) {
    console.error("Edit class error:", error);

    res.status(500).json({
      success: false,
      message: "Unable to update class",
      error: error.message
    });
  }
});


// ==========================================
// DELETE CLASS
// DELETE /api/classes/:id
//
// Safety: jis class me students hain wo delete nahi hoti
// (students ka data kabhi nahi hatta). Pehle students ko
// dusri class me shift / delete karo, phir class delete hogi.
// ==========================================

app.delete("/api/classes/:id", async (req, res) => {

  try {

    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid class id"
      });
    }

    const classData = await Class.findById(id);

    if (!classData) {
      return res.status(404).json({
        success: false,
        message: "Class not found"
      });
    }

    const studentCount = await Student.countDocuments({
      "academic.class": classData.name
    });

    if (studentCount > 0) {
      return res.status(409).json({
        success: false,
        message:
          `Is class me ${studentCount} student(s) hain, isliye class delete nahi ho sakti. ` +
          `Pehle students ko dusri class me shift karo ya delete karo.`,
        studentCount
      });
    }

    await Class.findByIdAndDelete(id);

    res.json({
      success: true,
      message: `Class "${classData.name}" deleted successfully.`,
      deletedClass: classData
    });

  } catch (error) {

    console.error("Delete class error:", error);

    res.status(500).json({
      success: false,
      message: "Unable to delete class",
      error: error.message
    });

  }
});


/* =============================================================
   SYLLABUS ROUTES
   =============================================================
   Har class ka apna alag syllabus document hota hai (className
   se unique). Fixed terms: unit1, unit2, halfYearly, unit3,
   unit4, annual. Har term ke andar subject rows hote hain
   (subject, chapterFrom, chapterTo, extra note).
============================================================= */


// ==========================================
// CREATE / UPDATE (UPSERT) SYLLABUS FOR A CLASS
// Admin class.html se poora syllabus form save karega
// ==========================================

app.post("/api/syllabus", async (req, res) => {

    try {

        const { className, terms } = req.body;

        if (!className || !className.trim()) {

            return res.status(400).json({
                success: false,
                message: "Class name is required."
            });

        }

        const cleanClassName = className.trim();

        // Fixed term keys - kisi aur key ko ignore kar do
        const termKeys = [
            "unit1",
            "unit2",
            "halfYearly",
            "unit3",
            "unit4",
            "annual"
        ];

        const cleanedTerms = {};

        termKeys.forEach((key) => {

            const rows = (terms && Array.isArray(terms[key])) ? terms[key] : [];

            cleanedTerms[key] = rows
                .filter((row) => row && row.subject && row.subject.trim())
                .map((row) => ({
                    subject: row.subject.trim(),
                    chapterFrom: (row.chapterFrom || "").toString().trim(),
                    chapterTo: (row.chapterTo || "").toString().trim(),
                    extra: (row.extra || "").toString().trim()
                }));

        });

        const updatedSyllabus = await Syllabus.findOneAndUpdate(
            { className: cleanClassName },
            {
                className: cleanClassName,
                terms: cleanedTerms
            },
            {
                new: true,
                upsert: true,
                setDefaultsOnInsert: true
            }
        );

        res.status(200).json({
            success: true,
            message: "Syllabus saved successfully.",
            syllabus: updatedSyllabus
        });

    } catch (error) {

        console.error("Save syllabus error:", error);

        res.status(500).json({
            success: false,
            message: "Unable to save syllabus."
        });

    }

});


// ==========================================
// GET SYLLABUS FOR ONE CLASS
// class.html (create/view) + teacher.html (assigned class) dono
// isi route ko use karenge
// ==========================================

app.get("/api/syllabus/:className", async (req, res) => {

    try {

        const { className } = req.params;

        const syllabus = await Syllabus.findOne({
            className: className
        });

        if (!syllabus) {

            return res.status(404).json({
                success: false,
                message: "No syllabus found for this class.",
                syllabus: null
            });

        }

        res.status(200).json({
            success: true,
            syllabus
        });

    } catch (error) {

        console.error("Fetch syllabus error:", error);

        res.status(500).json({
            success: false,
            message: "Unable to fetch syllabus."
        });

    }

});


// ==========================================
// GET ALL CLASSES' SYLLABUS TOGETHER
// view-syllabus.html isse ek sath sabhi class ka syllabus dikhayega
// ==========================================

app.get("/api/syllabus", async (req, res) => {

    try {

        const syllabusList = await Syllabus
            .find()
            .sort({ className: 1 });

        res.status(200).json({
            success: true,
            count: syllabusList.length,
            syllabus: syllabusList
        });

    } catch (error) {

        console.error("Fetch all syllabus error:", error);

        res.status(500).json({
            success: false,
            message: "Unable to fetch syllabus list."
        });

    }

});


// ==========================================
// GET ONE STUDENT'S ATTENDANCE FOR A FULL MONTH
// month format: YYYY-MM  (used by attendance-fetch.html monthly view + PDF)
// ==========================================

app.get(
    "/api/attendance/student-month/:studentMongoId/:month",
    async (req, res) => {

        try {

            const { studentMongoId, month } = req.params;

            const match = /^(\d{4})-(\d{2})$/.exec(month);

            if (
                !match ||
                !mongoose.Types.ObjectId.isValid(studentMongoId)
            ) {

                return res.status(400).json({
                    success: false,
                    message: "Valid student and month (YYYY-MM) are required."
                });

            }

            const year = Number(match[1]);
            const monthIndex = Number(match[2]) - 1;

            if (monthIndex < 0 || monthIndex > 11) {

                return res.status(400).json({
                    success: false,
                    message: "Invalid month."
                });

            }

            const student = await Student
                .findById(studentMongoId)
                .lean();

            if (!student) {

                return res.status(404).json({
                    success: false,
                    message: "Student not found."
                });

            }

            const start = new Date(year, monthIndex, 1);
            const end = new Date(year, monthIndex + 1, 1);

            const records = await Attendance.find({
                date: { $gte: start, $lt: end },
                "students.studentId": student._id
            })
                .sort({ date: 1 })
                .lean();

            const pad = n => String(n).padStart(2, "0");

            const days = records.map(record => {

                const entry = record.students.find(
                    item => String(item.studentId) === String(student._id)
                );

                const d = new Date(record.date);

                return {
                    date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
                    className: record.className,
                    status: entry?.status || "Absent",
                    isHoliday: !!record.isHoliday,
                    holidayReason: record.holidayReason || "",
                    holidayName: record.holidayName || ""
                };

            });

            res.status(200).json({
                success: true,
                month,
                student: {
                    _id: student._id,
                    studentName: student.studentName || "",
                    rollNumber: student.rollNumber || "",
                    className: student.academic?.class || "",
                    fatherName: student.fatherName || student.father?.name || "",
                    motherName: student.motherName || student.mother?.name || ""
                },
                days
            });

        } catch (error) {

            console.error("Student month attendance error:", error);

            res.status(500).json({
                success: false,
                message: "Unable to load monthly attendance."
            });

        }

    }
);


// ==========================================
// PAPER SUBMIT (exam copy submit hui ya nahi)
// class + exam (Unit 1 / Half Yearly ...) + subject -> har student YES / NO
// ==========================================

const PAPER_EXAMS = ["Unit 1", "Unit 2", "Half Yearly", "Unit 3", "Unit 4", "Annual"];
const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

function paperExamOrder(exam) {
    const i = PAPER_EXAMS.indexOf(exam);
    return i === -1 ? PAPER_EXAMS.length : i;
}

function isoToDMY(iso) {
    if (!ISO_DATE_REGEX.test(String(iso || ""))) return String(iso || "");
    const [y, m, d] = iso.split("-");
    return `${d}/${m}/${y}`;
}

function sortPaperSubmissions(list) {
    return list.sort((a, b) =>
        paperExamOrder(a.exam) - paperExamOrder(b.exam) ||
        String(a.date || "").localeCompare(String(b.date || "")) ||
        a.subject.localeCompare(b.subject)
    );
}

async function paperUpdatedBy(req) {
    if (req.user?.role === "admin") return "Admin";
    if (req.user?.role === "teacher") {
        const t = await Teacher.findById(req.user.id).select("name").lean().catch(() => null);
        return (t && t.name) || "Teacher";
    }
    return "";
}

// Paper Submit PDF: har class (aur "All" me har exam) ka alag table.
// Har student ek row, har subject ek column (Yes / No / -).
function sortClassNames(list) {
    return [...new Set(list.map(c => String(c || "").trim()).filter(Boolean))]
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

// className "All" ho to: diye gaye classes (teacher ki assigned) warna saari classes
async function resolvePaperClasses(className, classesParam) {
    if (className !== "All") return [className];
    const given = (Array.isArray(classesParam) ? classesParam : String(classesParam || "").split(","))
        .map(c => String(c).trim()).filter(Boolean).slice(0, 100);
    if (given.length) return sortClassNames(given);
    const all = await Class.find().select("name").lean();
    return sortClassNames(all.map(c => c.name));
}

async function sendPaperSubmitPdf(res, classNames, exam) {
    const subFilter = { className: { $in: classNames } };
    if (exam && exam !== "All") subFilter.exam = exam;

    const [students, submissions] = await Promise.all([
        Student.find({ "academic.class": { $in: classNames } })
            .select("studentName rollNumber studentId father.name academic.class").lean(),
        PaperSubmission.find(subFilter).lean()
    ]);
    sortPaperSubmissions(submissions);

    const byRoll = (a, b) =>
        (Number(a.rollNumber) || 9999) - (Number(b.rollNumber) || 9999) ||
        String(a.studentName || "").localeCompare(String(b.studentName || ""));

    // sections: class -> exam -> subjects
    const sections = [];
    classNames.forEach(cls => {
        const clsStudents = students.filter(s => String(s.academic?.class || "").trim() === cls).sort(byRoll);
        const clsSubs = submissions.filter(s => s.className === cls);
        const exams = [...new Set(clsSubs.map(s => s.exam))];
        exams.forEach(ex => sections.push({ cls, exam: ex, students: clsStudents, subs: clsSubs.filter(s => s.exam === ex) }));
    });

    const safe = v => String(v).replace(/[^a-z0-9]+/gi, "_").replace(/^_|_$/g, "");
    const clsLabel = classNames.length === 1 ? classNames[0] : "All_Classes";
    const fileName = `Paper_Submit_${safe(clsLabel)}_${safe(exam && exam !== "All" ? exam : "All_Exams")}.pdf`;

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);

    const doc = new PDFDocument({ size: "A4", layout: "landscape", margin: 30, bufferPages: true });
    doc.pipe(res);

    const W = doc.page.width;
    const H = doc.page.height;
    const mx = 30;
    const RED = "#c82828";
    const DARK = "#1e1e1e";
    const MUTED = "#82828f";
    const GREEN = "#2b7a3a";
    const bottom = H - 40;
    const classTitle = c => /^\d+$/.test(c) ? `Class ${c}` : c;

    let first = true;
    const newPage = () => {
        if (!first) doc.addPage({ size: "A4", layout: "landscape", margin: 30 });
        first = false;
    };

    const schoolHeader = (title, sub) => {
        doc.fillColor(RED).font("Helvetica-Bold").fontSize(18).text("SUN SHINE JUNIOR HIGH SCHOOL", mx, 24, { width: W - mx * 2, align: "center" });
        doc.fillColor(DARK).font("Helvetica").fontSize(8.5)
            .text("20 Futa Road, Mohaila Garhi Nai Aabadi Pilkhuwa Hapur, Uttar Pradesh-245304", { width: W - mx * 2, align: "center" });
        doc.moveDown(0.5).font("Helvetica-Bold").fontSize(13).text(title, { width: W - mx * 2, align: "center" });
        if (sub) doc.font("Helvetica").fontSize(9).fillColor(MUTED).text(sub, { width: W - mx * 2, align: "center" });
        const y = doc.y + 4;
        doc.moveTo(mx, y).lineTo(W - mx, y).lineWidth(1).strokeColor(RED).stroke();
        return y + 10;
    };

    if (!sections.length) {
        newPage();
        const y = schoolHeader("PAPER SUBMIT REPORT", `${classNames.length === 1 ? classTitle(classNames[0]) : "All Classes"} · ${exam && exam !== "All" ? exam : "All Exams"}`);
        doc.font("Helvetica-Oblique").fontSize(11).fillColor(MUTED)
            .text("No paper submit record found.", mx, y + 30, { width: W - mx * 2, align: "center" });
    }

    const MAX_SUBJECTS = 9; // isse zyada ho to table do hisso me
    sections.forEach(sec => {
        const ids = new Set(sec.students.map(s => String(s._id)));
        const maps = sec.subs.map(s => {
            const m = {};
            (s.records || []).forEach(r => { m[String(r.studentMongoId)] = r.status; });
            return m;
        });

        const parts = Math.ceil(sec.subs.length / MAX_SUBJECTS);
        const per = Math.ceil(sec.subs.length / parts);
        for (let start = 0; start < sec.subs.length; start += per) {
            const subs = sec.subs.slice(start, start + per);
            const subMaps = maps.slice(start, start + per);
            const part = parts > 1 ? ` (Part ${start / per + 1} of ${parts})` : "";

            newPage();
            let y = schoolHeader(
                `PAPER SUBMIT REPORT - ${classTitle(sec.cls).toUpperCase()} - ${sec.exam.toUpperCase()}${part}`,
                `Students: ${sec.students.length}  ·  Subjects: ${sec.subs.length}  ·  Yes = copy submitted, No = not submitted, - = not marked`
            );

            const cols = [
                { h: "#", w: 22, a: "center" },
                { h: "Roll", w: 30, a: "center" },
                { h: "Student Name", w: 120 },
                { h: "Father Name", w: 105 },
                ...subs.map(s => ({ h: s.subject + (s.date ? `\n${isoToDMY(s.date)}` : ""), w: 55, a: "center", sub: true })),
                { h: "Total Yes", w: 40, a: "center" },
                { h: "Total No", w: 40, a: "center" }
            ];
            const total = cols.reduce((s, c) => s + c.w, 0);
            const scale = Math.min((W - mx * 2) / total, 1.6);
            let cx = mx;
            cols.forEach(c => { c.w *= scale; c.x = cx; cx += c.w; });
            const tableW = cx - mx;

            doc.font("Helvetica-Bold").fontSize(7.5);
            const headH = Math.max(...cols.map(c => doc.heightOfString(c.h, { width: c.w - 4, align: "center" }))) + 8;
            const header = () => {
                doc.rect(mx, y, tableW, headH).fill(RED);
                doc.font("Helvetica-Bold").fontSize(7.5).fillColor("#ffffff");
                cols.forEach(c => doc.text(c.h, c.x + 2, y + 4, { width: c.w - 4, align: c.a || "left" }));
                y += headH;
            };
            header();

            const rowH = 16;
            const drawRow = (cells, opts = {}) => {
                if (y + rowH > bottom) {
                    doc.addPage({ size: "A4", layout: "landscape", margin: 30 });
                    y = 30;
                    header();
                }
                if (opts.bg) doc.rect(mx, y, tableW, rowH).fill(opts.bg);
                cells.forEach((t, k) => {
                    const c = cols[k];
                    let color = DARK;
                    let font = opts.bold ? "Helvetica-Bold" : "Helvetica";
                    if (c.sub && !opts.bold) {
                        if (t === "Yes") { color = GREEN; font = "Helvetica-Bold"; }
                        else if (t === "No") { color = RED; font = "Helvetica-Bold"; }
                        else color = MUTED;
                    }
                    doc.font(font).fontSize(8).fillColor(color)
                        .text(String(t), c.x + 3, y + 4.5, { width: c.w - 6, align: c.a || "left", lineBreak: false, ellipsis: true });
                });
                doc.moveTo(mx, y + rowH).lineTo(mx + tableW, y + rowH).lineWidth(0.4).strokeColor("#e2d8cc").stroke();
                y += rowH;
            };

            if (!sec.students.length) {
                doc.font("Helvetica-Oblique").fontSize(10).fillColor(MUTED)
                    .text("No students in this class.", mx, y + 10, { width: tableW, align: "center" });
                continue;
            }

            sec.students.forEach((st, i) => {
                let yes = 0, no = 0;
                const cells = subMaps.map(m => {
                    const v = m[String(st._id)];
                    if (v === "YES") { yes++; return "Yes"; }
                    if (v === "NO") { no++; return "No"; }
                    return "-";
                });
                drawRow([i + 1, st.rollNumber || "-", st.studentName || "-", st.father?.name || "-", ...cells, yes, no],
                    { bg: i % 2 === 0 ? "#faf6f0" : null });
            });

            const count = (m, v) => Object.entries(m).filter(([id, s]) => ids.has(id) && s === v).length;
            drawRow(["", "", "Total Submitted (Yes)", "", ...subMaps.map(m => count(m, "YES")), "", ""], { bold: true, bg: "#e8f5ec" });
            drawRow(["", "", "Total Not Submitted (No)", "", ...subMaps.map(m => count(m, "NO")), "", ""], { bold: true, bg: "#fdecea" });
        }
    });

    // page numbers
    const range = doc.bufferedPageRange();
    for (let i = 0; i < range.count; i++) {
        doc.switchToPage(range.start + i);
        doc.page.margins.bottom = 0;
        doc.font("Helvetica").fontSize(7.5).fillColor(MUTED)
            .text(`Page ${i + 1} of ${range.count}  ·  Generated ${isoToDMY(new Date(Date.now() + IST_OFFSET_MS).toISOString().slice(0, 10))}`,
                mx, H - 26, { width: W - mx * 2, align: "center", lineBreak: false });
    }
    doc.end();
}

// GET: ek class + exam ke saare subjects (+ admit card schedule, subject/date suggest karne ke liye)
app.get("/api/paper-submit", async (req, res) => {
    try {
        const exam = String(req.query.exam || "").trim();
        const className = String(req.query.className || "").trim();

        if (!className) {
            return res.status(400).json({ success: false, message: "Class is required" });
        }

        const filter = { className };
        if (exam && exam !== "All") filter.exam = exam;

        const [submissions, admitCard] = await Promise.all([
            PaperSubmission.find(filter).lean(),
            exam && exam !== "All" ? AdmitCard.findOne({ exam, className }).lean() : null
        ]);

        sortPaperSubmissions(submissions);

        const schedule = (admitCard?.subjects || [])
            .filter(s => s.subject && !/holiday/i.test(s.subject))
            .map(s => ({ subject: s.subject, date: s.date || "" }));

        res.json({ success: true, submissions, schedule });

    } catch (error) {
        console.error("PAPER SUBMIT FETCH ERROR:", error);
        res.status(500).json({ success: false, message: "Unable to load paper submit data." });
    }
});

// POST: ek subject save / update (exam + class + subject same ho to update)
app.post("/api/paper-submit", async (req, res) => {
    try {
        const exam = String(req.body.exam || "").trim();
        const className = String(req.body.className || "").trim();
        const subject = String(req.body.subject || "").trim();
        const date = String(req.body.date || "").trim();
        const originalSubject = String(req.body.originalSubject || "").trim();
        const records = Array.isArray(req.body.records) ? req.body.records : [];

        if (!exam || !className || !subject) {
            return res.status(400).json({ success: false, message: "Exam, class and subject are required" });
        }

        if (subject.length > 60) {
            return res.status(400).json({ success: false, message: "Subject name is too long" });
        }

        if (date && !ISO_DATE_REGEX.test(date)) {
            return res.status(400).json({ success: false, message: "Invalid date" });
        }

        const cleanRecords = [];
        const seen = new Set();
        for (const r of records) {
            const id = String(r?.studentMongoId || "");
            const status = String(r?.status || "").toUpperCase();
            if (!mongoose.Types.ObjectId.isValid(id) || seen.has(id)) continue;
            if (status !== "YES" && status !== "NO") continue;
            seen.add(id);
            cleanRecords.push({ studentMongoId: id, status });
        }

        // Subject ka naam badla ho to naya naam pehle se na ho
        if (originalSubject && originalSubject !== subject) {
            const clash = await PaperSubmission.exists({ exam, className, subject });
            if (clash) {
                return res.status(409).json({ success: false, message: `${subject} already exists for ${exam}` });
            }
        }

        const updatedBy = await paperUpdatedBy(req);

        const doc = await PaperSubmission.findOneAndUpdate(
            { exam, className, subject: originalSubject || subject },
            { exam, className, subject, date, records: cleanRecords, updatedBy },
            { new: true, upsert: true, runValidators: true }
        );

        res.json({ success: true, message: "Paper submit saved", data: doc });

    } catch (error) {
        if (error && error.code === 11000) {
            return res.status(409).json({ success: false, message: "This subject already exists for this exam" });
        }
        console.error("PAPER SUBMIT SAVE ERROR:", error);
        res.status(500).json({ success: false, message: "Unable to save paper submit." });
    }
});

// DELETE: sirf admin (teacher rules me nahi hai)
app.delete("/api/paper-submit/:id", async (req, res) => {
    try {
        if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
            return res.status(400).json({ success: false, message: "Invalid id" });
        }
        const doc = await PaperSubmission.findByIdAndDelete(req.params.id);
        if (!doc) {
            return res.status(404).json({ success: false, message: "Record not found" });
        }
        res.json({ success: true, message: "Subject deleted" });
    } catch (error) {
        console.error("PAPER SUBMIT DELETE ERROR:", error);
        res.status(500).json({ success: false, message: "Unable to delete." });
    }
});

// PDF download (website: fetch + token). className "All" = saari classes ek PDF me
app.get("/api/paper-submit/download", async (req, res) => {
    try {
        const className = String(req.query.className || "").trim();
        const exam = String(req.query.exam || "All").trim();
        if (!className) {
            return res.status(400).json({ success: false, message: "Class is required" });
        }
        const classNames = await resolvePaperClasses(className, req.query.classes);
        await sendPaperSubmitPdf(res, classNames, exam);
    } catch (error) {
        console.error("PAPER SUBMIT DOWNLOAD ERROR:", error);
        if (!res.headersSent) res.status(500).json({ success: false, message: "Unable to download." });
        else res.end();
    }
});

// Mobile app: chhota link jo phone ke browser me khul ke PDF download kare
app.post("/api/paper-submit/download-link", async (req, res) => {
    try {
        const className = String(req.body.className || "").trim().slice(0, 60);
        const exam = String(req.body.exam || "All").trim().slice(0, 40);
        if (!className) {
            return res.status(400).json({ success: false, message: "Class is required" });
        }
        const classes = Array.isArray(req.body.classes)
            ? req.body.classes.map(c => String(c).trim().slice(0, 60)).filter(Boolean).slice(0, 100)
            : [];
        const token = createDownloadToken({ kind: "paper-submit", className, exam, classes });
        res.json({ success: true, path: "/files/paper-submit?t=" + encodeURIComponent(token) });
    } catch (error) {
        console.error("PAPER SUBMIT LINK ERROR:", error);
        res.status(500).json({ success: false, message: "Unable to create download link." });
    }
});

app.get("/files/paper-submit", async (req, res) => {
    try {
        const info = verifyToken(String(req.query.t || ""));
        if (!info || info.role !== "download" || info.kind !== "paper-submit") {
            return res.status(401).send("This download link has expired. Please tap Download again in the app.");
        }
        const classNames = await resolvePaperClasses(info.className, info.classes);
        await sendPaperSubmitPdf(res, classNames, info.exam);
    } catch (error) {
        console.error("PAPER SUBMIT FILE ERROR:", error);
        if (!res.headersSent) res.status(500).send("Unable to download.");
        else res.end();
    }
});


// ==========================================
// DATE SHEET PDF (har class ka ek page, saare exams)
// Sirf admin (TEACHER_RULES me nahi hai)
// ==========================================

// className "All" = jin classes ki date sheet bani hai wo saari
async function loadDateSheets(className) {
    const filter = { exam: { $in: DATE_SHEET_EXAMS } };
    if (className !== "All") filter.className = className;
    const cards = await AdmitCard.find(filter).lean();
    return sortClassNamesNaturally(cards.map(c => c.className)).map(name => ({
        className: name,
        cards: cards.filter(c => String(c.className).trim() === name)
    }));
}

async function sendDateSheetPdf(res, className) {
    const classes = await loadDateSheets(className);
    if (!classes.length) {
        return res.status(404).json({ success: false, message: "Date sheet not created yet" });
    }
    const label = className === "All" ? "All_Classes" : className.replace(/[^a-z0-9]+/gi, "_");
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="Date_Sheet_${label}.pdf"`);
    writeDateSheetPdf(res, classes);
}

function dateSheetError(res, error) {
    console.error("DATE SHEET ERROR:", error);
    if (!res.headersSent) res.status(500).json({ success: false, message: "Unable to download date sheet." });
    else res.end();
}

// Kis class ke kaunse exam ki date sheet bani hai
app.get("/api/datesheet/classes", async (req, res) => {
    try {
        const classes = (await loadDateSheets("All")).map(c => ({
            className: c.className,
            exams: DATE_SHEET_EXAMS.filter(e => c.cards.some(card => card.exam === e))
        }));
        res.json({ success: true, exams: DATE_SHEET_EXAMS, classes });
    } catch (error) {
        dateSheetError(res, error);
    }
});

// Website: fetch + token
app.get("/api/datesheet/download", async (req, res) => {
    try {
        await sendDateSheetPdf(res, String(req.query.className || "All").trim());
    } catch (error) {
        dateSheetError(res, error);
    }
});

// Mobile app: chhota link jo phone ke browser me khul ke PDF download kare
app.post("/api/datesheet/download-link", async (req, res) => {
    try {
        const className = String(req.body.className || "All").trim().slice(0, 60);
        const token = createDownloadToken({ kind: "datesheet", className });
        res.json({ success: true, path: "/files/datesheet?t=" + encodeURIComponent(token) });
    } catch (error) {
        dateSheetError(res, error);
    }
});

app.get("/files/datesheet", async (req, res) => {
    try {
        const info = verifyToken(String(req.query.t || ""));
        if (!info || info.role !== "download" || info.kind !== "datesheet") {
            return res.status(401).send("This download link has expired. Please tap Download again in the app.");
        }
        await sendDateSheetPdf(res, info.className);
    } catch (error) {
        dateSheetError(res, error);
    }
});


// Test route
app.get("/", (req, res) => {

    res.send("School Management Server is running.");

});


// Start Server
const PORT = process.env.PORT || 5000;

app.listen(PORT, () => {

    console.log(`Server running on for the port ${PORT}`);

});