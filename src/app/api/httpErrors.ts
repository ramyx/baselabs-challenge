import { AppError } from '@/application/errors';
import { ZodError } from 'zod';

/**
 * The only place an exception becomes a status code. Anything that is not an
 * AppError or a ZodError is a bug, so it becomes a 500 with no internal detail in
 * the body — the detail goes to the server log instead.
 */
export function toErrorResponse(error: unknown): Response {
    if (error instanceof ZodError) {
        return Response.json(
            {
                error: 'validation_failed',
                message: 'The request body is not valid',
                details: error.issues.map((issue) => ({
                    path: issue.path.join('.'),
                    message: issue.message,
                })),
            },
            { status: 422 },
        );
    }

    if (error instanceof AppError) {
        return Response.json({ error: error.code, message: error.message }, { status: error.status });
    }

    console.error('Unhandled error:', error);
    return Response.json(
        { error: 'internal_error', message: 'The request failed and the transaction was rolled back' },
        { status: 500 },
    );
}
