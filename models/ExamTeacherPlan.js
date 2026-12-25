const mongoose = require("mongoose");

const TIME_REGEX = /^([01]\d|2[0-3]):[0-5]\d$/;

const dutySchema = new mongoose.Schema(
    {
        teacherMongoId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Teacher"
        },
        teacherId: {
            type: String,
            default: ""
        },
        teacherName: {
            type: String,
            required: true,
            trim: true
        },
        subject: {
            type: String,
            required: true,
            trim: true
        },
        className: {
            type: String,
            default: "",
            trim: true
        },
        roomNo: {
            type: String,
            required: true,
            trim: true
        },
        date: {
            type: String,
            required: true
        },
        day: {
            type: String,
            required: true
        },
        startTime: {
            type: String,
            default: "",
            validate: {
                validator: v => v === "" || TIME_REGEX.test(v),
                message: "Start time must be in HH:mm format"
            }
        },
        endTime: {
            type: String,
            default: "",
            validate: {
                validator: v => v === "" || TIME_REGEX.test(v),
                message: "End time must be in HH:mm format"
            }
        }
    },
    { _id: false }
);

const examTeacherPlanSchema = new mongoose.Schema(
    {
        exam: {
            type: String,
            required: true,
            unique: true,
            trim: true
        },
        duties: {
            type: [dutySchema],
            default: []
        }
    },
    { timestamps: true }
);

module.exports = mongoose.model(
    "ExamTeacherPlan",
    examTeacherPlanSchema,
    "examteacherplans"
);
