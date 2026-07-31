/**
 * Application errors carry the HTTP status with them, so route handlers map
 * failures without re-deriving what went wrong. Anything that is not an AppError
 * is a bug, and becomes a 500.
 */
export class AppError extends Error {
    constructor(
        readonly status: number,
        readonly code: string,
        message: string,
    ) {
        super(message);
        this.name = new.target.name;
    }
}

export class NotFoundError extends AppError {
    constructor(message: string) {
        super(404, 'not_found', message);
    }
}

/** Validation or business-rule failure: the request was understood and refused. */
export class BusinessRuleError extends AppError {
    constructor(code: string, message: string) {
        super(422, code, message);
    }
}

/** Same idempotency key, different payload — or an identical request still running. */
export class ConflictError extends AppError {
    constructor(code: string, message: string) {
        super(409, code, message);
    }
}
