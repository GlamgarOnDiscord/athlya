import { describe, expect, it } from 'vitest';

import { buttonVariants } from './button-variants';

describe('buttonVariants', () => {
  it('drops the transparent base border when a variant sets a border colour', () => {
    const classes = buttonVariants({ variant: 'outline', size: 'sm' }).split(' ');
    expect(classes).toContain('border-border');
    expect(classes).not.toContain('border-transparent');
  });

  it('keeps the transparent base border for variants without a border colour', () => {
    expect(buttonVariants().split(' ')).toContain('border-transparent');
  });

  it('lets a caller class override a variant class', () => {
    const classes = buttonVariants({ variant: 'outline', className: 'border-input' }).split(' ');
    expect(classes).toContain('border-input');
    expect(classes).not.toContain('border-border');
  });
});
