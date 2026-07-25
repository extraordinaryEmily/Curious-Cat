import { Component } from 'react';

// Without this, an uncaught render error anywhere in Host/Player (e.g. calling .trim() on
// a question whose text somehow arrived undefined) unmounts the ENTIRE React tree -- the
// screen just goes fully blank with nothing in it, and the only fix is refreshing the page
// (which loses the in-memory socket connection and can trigger the "Name already taken"
// bug on rejoin, compounding the problem). This boundary catches render errors below it
// and shows a small recoverable message instead of a blank screen.
class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidCatch(error, info) {
    // eslint-disable-next-line no-console
    console.error('[ErrorBoundary] Caught a render error:', error, info);
  }

  handleReload = () => {
    window.location.reload();
  };

  render() {
    if (this.state.hasError) {
      return (
        <div
          style={{
            width: '100dvw',
            height: '100dvh',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: '16px',
            padding: '24px',
            boxSizing: 'border-box',
            backgroundColor: '#D67C6D',
            color: '#FFFFFF',
            textAlign: 'center',
            fontFamily: 'sans-serif'
          }}
        >
          <p style={{ fontSize: '20px', margin: 0 }}>Something went wrong.</p>
          <p style={{ fontSize: '16px', margin: 0, opacity: 0.9 }}>
            Please reload and rejoin the room.
          </p>
          <button
            onClick={this.handleReload}
            style={{
              marginTop: '8px',
              padding: '10px 24px',
              borderRadius: '999px',
              border: 'none',
              backgroundColor: '#FFFFFF',
              color: '#B96759',
              fontWeight: 'bold',
              cursor: 'pointer'
            }}
          >
            Reload
          </button>
        </div>
      );
    }

    return this.props.children;
  }
}

export default ErrorBoundary;
