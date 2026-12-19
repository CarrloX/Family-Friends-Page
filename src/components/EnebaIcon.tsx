import React from 'react';
import enebaLogoUrl from '../assets/eneba-logo.svg';

export const EnebaIcon: React.FC<{ className?: string }> = ({ className = '' }) => (
  <img
    src={enebaLogoUrl}
    alt="Eneba"
    className={`eneba-logo-img ${className}`}
    width={16}
    height={16}
    loading="eager"
  />
);
