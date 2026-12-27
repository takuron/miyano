/** 仅将预定义错误和公开响应头传给调用方。 */
export class ApiError extends Error {
	status: number;
	code: string;
	headers: Record<string, string>;

	constructor(status: number, code: string, headers: Record<string, string> = {}) {
		super(code === 'INVALID_CREDENTIALS' ? 'Invalid username or password.' :
			code[0] + code.slice(1).toLowerCase().replaceAll('_', ' ') + '.');
		this.status = status;
		this.code = code;
		this.headers = headers;
	}
}

/** 将必要存储操作失败映射为可退避的服务异常。 */
export async function stored<T>(operation: Promise<T>) {
	try {
		return await operation;
	} catch {
		throw new ApiError(503, 'SERVICE_UNAVAILABLE');
	}
}
