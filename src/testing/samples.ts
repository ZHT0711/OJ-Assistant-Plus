import type { Sample } from '../practice/problem';

export function validSamples(value: any): value is Sample[] {
    return Array.isArray(value) && value.length <= 100 && value.every(sample => sample && typeof sample.input === 'string' && typeof sample.output === 'string' && sample.input.length + sample.output.length <= 2 * 1024 * 1024);
}
export function sameSamples(left: Sample[], right: Sample[]): boolean {
    return left.length === right.length && left.every((sample, index) => sample.input === right[index].input && sample.output === right[index].output);
}
