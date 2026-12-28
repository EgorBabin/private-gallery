import styles from './Button.module.css';

export default function Button({
  children,
  onClick,
  type = 'button',
  className = '',
  ...rest
}) {
  return (
    <button
      type={type}
      className={className ? `${styles.btn} ${className}` : styles.btn}
      onClick={onClick}
      {...rest}
    >
      {children}
    </button>
  );
}
