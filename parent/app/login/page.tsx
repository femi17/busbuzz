import styles from "./onboarding.module.css";
import InstallPrompt from "../components/InstallPrompt";
import LoginForm from "./LoginForm";
import LoginShell from "./LoginShell";

export const metadata = {
  title: "BusBuzz — Sign in",
};

export default function LoginPage() {
  return (
    <LoginShell>
      <h1 className={styles.title}>
        Know exactly where the <em>bus</em> is.
      </h1>
      <p className={styles.lead}>
        Follow your child&apos;s school bus live, and get a ping the moment they board or the bus
        reaches your stop.
      </p>

      <LoginForm />

      <InstallPrompt />
    </LoginShell>
  );
}
